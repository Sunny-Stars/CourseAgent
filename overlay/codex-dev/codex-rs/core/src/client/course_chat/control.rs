//! Per-turn control for the course adapter. Codex owns dispatch and tool history.
//! No task text, model reasoning, or website content is used as policy.
use serde::Deserialize;
use serde_json::Value;
use serde_json::json;

use super::ChatRequest;
use super::PREPARE_PACKAGES;
use super::Result;
use super::WEB_TOOLS;
use super::invalid;

pub(super) const POLICY: &str = include_str!("plan.md");

#[derive(Clone, Copy, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Limits {
    requests: usize,
    calls: usize,
    stalls: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            requests: 16,
            calls: 24,
            stalls: 3,
        }
    }
}

impl Limits {
    fn load() -> Result<Self> {
        let Some(value) = std::env::var_os("CODEX_COURSE_LIMITS") else {
            return Ok(Self::default());
        };
        let invalid_limits = || invalid("invalid CODEX_COURSE_LIMITS");
        let limits: Self = serde_json::from_str(value.to_str().ok_or_else(invalid_limits)?)
            .map_err(|_| invalid_limits())?;
        if !(1..=64).contains(&limits.requests)
            || limits.calls > 128
            || !(1..=8).contains(&limits.stalls)
        {
            return Err(invalid_limits());
        }
        Ok(limits)
    }
}

// Ignore call IDs and JSON whitespace when comparing retries. Keep arguments only
// until the next batch has been assessed. Never copy them into control messages.
#[derive(PartialEq)]
pub(super) struct Action {
    pub(super) name: String,
    pub(super) args: Value,
}

#[derive(Default)]
pub(crate) struct CourseTurn {
    limits: Option<Limits>,
    requests: usize,
    calls: usize,
    stalls: usize,
    pending: Vec<(String, Action)>,
    failed: Vec<Action>,
}

#[derive(Clone, Copy, PartialEq)]
enum Outcome {
    Complete,
    Running,
    Failed,
    Denied,
    Empty,
    Cached,
}

#[derive(PartialEq)]
enum Feedback {
    Retry(&'static str),
    Repeated,
}

fn outcome(name: &str, text: &str, failed: bool) -> Outcome {
    // Read only the runtime header. A program can print arbitrary status lines.
    if matches!(name, "exec_command" | "write_stdin") {
        let header = text.split_once("\nOutput:").map(|(h, _)| h).unwrap_or("");
        if header
            .lines()
            .any(|l| l.starts_with("Process running with session ID "))
        {
            return Outcome::Running;
        }
        if let Some(code) = header
            .lines()
            .find_map(|l| l.strip_prefix("Process exited with code "))
            && code.trim().parse::<i32>().is_ok_and(|v| v != 0)
        {
            return Outcome::Failed;
        }
    }
    if WEB_TOOLS.contains(&name) || name == PREPARE_PACKAGES {
        let body = text.split_once("\nOutput:\n").map_or(text, |(_, s)| s);
        if let Ok(data) = serde_json::from_str::<Value>(body) {
            if data["ok"] == false || failed {
                return match data["error"].as_str() {
                    Some("access_denied" | "blocked_url" | "blocked_address") => Outcome::Denied,
                    Some("no_match" | "no_content") => Outcome::Empty,
                    _ => Outcome::Failed,
                };
            }
            if name == "web_search" && data["count"] == 0 {
                return Outcome::Empty;
            }
            // A cached page can still return a different offset or excerpt.
            if name != "fetch_url" && data["cached"] == true {
                return Outcome::Cached;
            }
        }
    }
    if failed {
        Outcome::Failed
    } else {
        Outcome::Complete
    }
}

impl CourseTurn {
    fn observe(&mut self, request: &ChatRequest) -> Option<Feedback> {
        if self.pending.is_empty() {
            return None;
        }
        let mut progress = false;
        let mut running = false;
        let mut failures = Vec::new();
        let mut denied = false;
        let mut empty = false;
        let mut cached = false;
        for (id, action) in self.pending.drain(..) {
            let message = request.body["messages"].as_array().and_then(|messages| {
                messages
                    .iter()
                    .rev()
                    .find(|msg| msg["role"] == "tool" && msg["tool_call_id"] == id)
            });
            let Some(text) = message.and_then(|m| m["content"].as_str()) else {
                // History may have been compacted. Do not infer success or redo a side effect.
                failures.push(action);
                continue;
            };
            match outcome(&action.name, text, request.failed.contains(&id)) {
                Outcome::Complete => {
                    progress = true;
                    continue;
                }
                Outcome::Running => {
                    running = true;
                    continue;
                }
                Outcome::Denied => denied = true,
                Outcome::Empty => empty = true,
                Outcome::Cached => cached = true,
                Outcome::Failed => {}
            }
            failures.push(action);
        }
        let repeated = !failures.is_empty() && failures.iter().all(|a| self.failed.contains(a));
        if progress {
            self.stalls = 0;
        } else if !running && !failures.is_empty() {
            self.stalls += 1;
        }
        self.failed = failures;
        if !progress && !running && repeated {
            return Some(Feedback::Repeated);
        }
        if self.failed.is_empty() {
            return None;
        }
        Some(Feedback::Retry(if denied {
            "Access denied. Respect the restriction. Use a different public source or report the gap."
        } else if empty {
            "No matching evidence. Change the query or source, or report insufficient evidence."
        } else if cached {
            "Already retrieved. Reuse the result and avoid repeating this lookup."
        } else {
            "Tool failure. Inspect the error, correct the cause or change approach. Keep successful results."
        }))
    }

    pub(super) fn begin(&mut self, request: &mut ChatRequest) -> Result<()> {
        let limits = match self.limits {
            Some(limits) => limits,
            None => *self.limits.insert(Limits::load()?),
        };
        if self.requests >= limits.requests {
            return Err(invalid("course request budget exhausted"));
        }
        self.requests += 1;
        let hint = self.observe(request);
        let remaining = limits.calls.saturating_sub(self.calls);
        // The final request is reserved for the answer. A batch may use several calls.
        let rounds = limits.requests - self.requests;
        let reason = if self.requests == limits.requests {
            Some("request_limit")
        } else if remaining == 0 {
            Some("call_limit")
        } else if hint == Some(Feedback::Repeated) {
            Some("repeated_failure")
        } else if self.stalls >= limits.stalls {
            Some("stalled")
        } else {
            None
        };
        let note = if let Some(reason) = reason {
            request.tools.clear();
            if let Some(obj) = request.body.as_object_mut() {
                obj.remove("tools");
            }
            format!(
                "Course status: final ({reason}). No more tools. Answer now using the evidence available. Identify unresolved parts and do not claim unverified success."
            )
        } else if let Some(Feedback::Retry(hint)) = hint {
            format!(
                "Course status: {hint} Remaining tool rounds: {rounds}. Calls left: {remaining}."
            )
        } else if remaining <= 3 || rounds <= 2 {
            let priority = if remaining == 1 || rounds == 1 {
                "Prioritize essential verification."
            } else {
                "Batch relevant independent reads now. Reserve the last tool round to verify primary evidence."
            };
            format!(
                "Course status: Remaining tool rounds: {rounds}. Calls left: {remaining}. {priority}"
            )
        } else {
            return Ok(());
        };
        if let Some(messages) = request.body["messages"].as_array_mut() {
            messages.push(json!({"role":"system","content":note}));
        }
        Ok(())
    }

    pub(super) fn accept(&mut self, actions: Vec<(String, Action)>) -> Result<()> {
        let limits = self
            .limits
            .ok_or_else(|| invalid("course limits unavailable"))?;
        if actions.len() > limits.calls.saturating_sub(self.calls) {
            return Err(invalid("tool batch exceeds course budget"));
        }
        self.calls += actions.len();
        self.pending = actions;
        Ok(())
    }
}
