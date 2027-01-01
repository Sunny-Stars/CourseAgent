import assert from "node:assert/strict";
import test from "node:test";
import {missingAnswerReason} from "../src/timing.ts";

const empty={finish:"length",issue:"output_truncated",visible_bytes:0,calls:0,output_tokens:8192};
test("only diagnose reasoning exhaustion with matching positive usage and no visible output",()=>{
  assert.equal(missingAnswerReason({...empty,reasoning_tokens:8192}),"reasoning_only_no_answer");
  assert.equal(missingAnswerReason(empty),"no_visible_answer_at_limit");
  assert.equal(missingAnswerReason({...empty,reasoning_tokens:7000}),"no_visible_answer_at_limit");
  assert.equal(missingAnswerReason({...empty,output_tokens:0,reasoning_tokens:0}),"no_visible_answer_at_limit");
});
test("separate partial answers, unknown visibility and tool replies",()=>{
  assert.equal(missingAnswerReason({...empty,visible_bytes:401}),"visible_answer_truncated");
  assert.equal(missingAnswerReason({...empty,visible_bytes:undefined}),undefined);
  assert.equal(missingAnswerReason({...empty,calls:1}),undefined);
  assert.equal(missingAnswerReason({...empty,finish:"stop"}),undefined);
  assert.equal(missingAnswerReason(undefined),undefined);
});
