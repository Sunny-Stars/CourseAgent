import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Phase = "startup" | "skills" | "attachments" | "codex" | "gateway" | "tools" | "export";

type ModelEvent = {request:number; finish:string; remaining:number; paired:number; final:boolean; issue?:string; calls:number; repair:boolean;
  visible_bytes?:number; input_tokens?:number; output_tokens?:number; reasoning_tokens?:number; elapsed_ms?:number};

// A length stop with no visible bytes has no answer prefix to continue.
// Do not infer how tokens were used when the provider omits the breakdown.
export function missingAnswerReason(event:Partial<ModelEvent> | undefined) {
  if (!event || event.finish!=="length" || event.issue!=="output_truncated" || event.calls!==0) return;
  if (event.visible_bytes===0) {
    if (event.output_tokens && event.output_tokens>0 && event.output_tokens===event.reasoning_tokens)
      return "reasoning_only_no_answer";
    return "no_visible_answer_at_limit";
  }
  if (event.visible_bytes && event.visible_bytes>0) return "visible_answer_truncated";
}

// Include time for one model decision, the tool batch it could launch and
// a separate answer. Cap the estimate so a single slow round cannot dominate.
export function closingWindow(gatewayPeak: number, batchPeak: number) {
  return Math.min(82000, Math.max(60000, 44000 + gatewayPeak + batchPeak));
}

// Save one opportunity to ask for a concise answer on a stalled connection.
// With little time left, give the current request the whole remaining window.
export function attemptWindow(remaining: number, canRecover: boolean, synthesizing=false) {
  if (!canRecover || remaining < 36000) return undefined;
  // Long final tables can take longer than a tool decision. Still leave a
  // separate recovery window inside the original absolute deadline.
  return Math.min(synthesizing?78000:42000, remaining - Math.min(23000, Math.floor(remaining * .40)));
}

export class TaskTiming {
  readonly started = performance.now();
  readonly workMs: number;
  readonly signal: AbortSignal;
  private stage: Phase = "startup";
  private since = this.started;
  gatewayPeak = 0;
  batchPeak = 0;
  lastBatch = 0;
  lastGateway = 0;
  finalOnly = false;
  recoveries = 0;
  answerRepairs = 0;
  rejectedAnswer?: string;
  repairBlocked?: "cancelled" | "request_limit" | "time_limit" | "already_attempted";
  private readonly pulse: NodeJS.Timeout;
  private readonly onTimeout = () => this.report();
  get phase(): Phase { return this.stage; }
  set phase(next: Phase) {
    const now = performance.now(), span = Math.round(now - this.since);
    if (this.stage === "gateway") {
      this.lastGateway = span;
      this.gatewayPeak = Math.max(span, this.gatewayPeak);
    }
    if (this.stage === "tools") {
      this.lastBatch = span;
      this.batchPeak = Math.max(span, this.batchPeak);
    }
    this.since = now;
    this.stage = next;
  }
  requestLimit?:number;
  private events: ModelEvent[]=[];
  record(event:TaskTiming["events"][number]) {
    if(this.events.length<64)this.events.push(event);
  }
  requests = 0;
  completed = 0;
  paired = 0;
  private reported = false;

  constructor(workMs = Number(process.env.COURSE_WORK_TIMEOUT_MS ?? "165000")) {
    if (!Number.isInteger(workMs) || workMs < 5000 || workMs > 3585000)
      throw new Error("invalid_work_timeout");
    this.workMs = workMs;
    this.signal = AbortSignal.timeout(workMs);
    // Write before cleanup: a blocked child may outlive the cancellation grace period.
    this.signal.addEventListener("abort", this.onTimeout, {once:true});
    // Keep Runner stdout exclusively for hb_result. These are real counters,
    // never synthetic tool responses or model messages.
    this.pulse=setInterval(()=>{
      if (!this.signal.aborted) process.stderr.write("CourseAgent: progress "+JSON.stringify(this.snapshot())+"\n");
    },15000).unref();
  }

  close() {
    clearInterval(this.pulse);
    this.signal.removeEventListener("abort",this.onTimeout);
  }

  get toolDeadline() {
    return Date.now() + this.remainingMs() - Math.min(45000,Math.floor(this.workMs * .30));
  }

  private snapshot() {
    return {phase:this.phase, phase_ms:Math.round(performance.now()-this.since),
      elapsed_ms:Math.round(performance.now()-this.started), work_ms:this.workMs,
      requests:this.requests, responses:this.completed, paired_tools:this.paired,
      last_gateway_ms:this.lastGateway, last_tool_batch_ms:this.lastBatch,
      max_gateway_ms:this.gatewayPeak, max_tool_batch_ms:this.batchPeak,
      final_only:this.finalOnly, recoveries:this.recoveries, answer_repairs:this.answerRepairs,
      rejected_answer:this.rejectedAnswer, repair_blocked:this.repairBlocked};
  }

  remainingMs() {
    return Math.max(0, this.workMs - Math.ceil(performance.now() - this.started));
  }

  report() {
    if (this.reported) return;
    this.reported = true;
    // Only fixed labels and counters. Never persist task content, headers or tool arguments.
    const event=this.events.at(-1);
    const diagnosis=!this.signal.aborted && this.repairBlocked && event?.request===this.requests
      ? missingAnswerReason(event) : undefined;
    const data = {reason:this.signal.aborted ? "task_timeout" : "task_failed", ...this.snapshot(),diagnosis,
      request_limit:this.requestLimit, remaining:this.requestLimit===undefined ? undefined : this.requestLimit-this.requests,
      events:this.events};
    try {
      const path = join(mkdtempSync(join(tmpdir(),"hb-failure-")), "diagnostic.json");
      writeFileSync(path, JSON.stringify(data)+"\n", {flag:"wx",mode:0o600});
      const detail=diagnosis ? ` diagnosis=${diagnosis} visible_bytes=${event?.visible_bytes} output_tokens=${event?.output_tokens??"unknown"} repair_blocked=${data.repair_blocked}` : "";
      process.stderr.write(`CourseAgent: phase=${data.phase} elapsed_ms=${data.elapsed_ms}${detail} diagnostic=${path}\n`);
    } catch {
      process.stderr.write("CourseAgent: "+JSON.stringify(data)+"\n");
    }
  }
}

// Reserve the last model round for an answer without launching another batch of tools.
export function finishIfNeeded(payload: {tools?: unknown[]; messages: unknown[]}, remainingMs: number,
                               windowMs = 60000, reserveRequests = false) {
  if (!payload.tools?.length || (!reserveRequests && remainingMs > windowMs)) return;
  delete payload.tools;
  const limit = reserveRequests ? "Finish the final response now. Allow for one possible repair if budget remains. " :
    "Time budget nearly exhausted. ";
  payload.messages.push({role:"system",content:
    limit + "Finish now using only verified results already available. " +
    "Return the answer itself in the requested format. If evidence is insufficient, say so. No further actions are available. Do not emit tool requests or internal protocol."});
}
