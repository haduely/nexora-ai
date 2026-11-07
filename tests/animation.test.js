"use strict";
/**
 * Proves Nexora really supports Roblox animation authoring:
 *  - the R15 (15 joints) and R6 (6 joints, spaced names) joint sets are exact
 *  - animation requests are detected, camera/cutscene requests are not
 *  - the injected reference uses real APIs (KeyframeSequenceProvider,
 *    RegisterKeyframeSequence, Animator:LoadAnimation, PoseEasingStyle)
 *  - the prompt stays inside its character budget
 *
 *   node tests/animation.test.js
 */

const animation = require("../server/lib/animation.js");
const promptLib = require("../server/lib/prompt.js");

let passed = 0;
let failed = 0;

function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log("  ok  " + name); })
    .catch((err) => { failed++; console.log("  FAIL " + name + " - " + err.message); });
}

function assert(condition, message) {
  if (!condition) throw new Error(message || "assertion failed");
}

const R15_NAMES = [
  "Root", "Waist", "Neck",
  "LeftShoulder", "LeftElbow", "LeftWrist",
  "RightShoulder", "RightElbow", "RightWrist",
  "LeftHip", "LeftKnee", "LeftAnkle",
  "RightHip", "RightKnee", "RightAnkle"
];
const R6_NAMES = ["RootJoint", "Neck", "Right Shoulder", "Left Shoulder", "Right Hip", "Left Hip"];

async function main() {
  console.log("Nexora animation authoring");

  await check("R15 has the 15 Motor6D joints, exact names", () => {
    assert(animation.R15_JOINTS.length === 15, "expected 15, got " + animation.R15_JOINTS.length);
    assert(JSON.stringify(animation.R15_JOINTS.map((j) => j.name)) === JSON.stringify(R15_NAMES), "joint names differ");
  });

  await check("R6 has the 6 spaced joint names", () => {
    assert(animation.R6_JOINTS.length === 6, "expected 6, got " + animation.R6_JOINTS.length);
    assert(JSON.stringify(animation.R6_JOINTS.map((j) => j.name)) === JSON.stringify(R6_NAMES), "joint names differ");
  });

  await check("detects an R15 wave emote", () => {
    const d = animation.detect("Animate an R15 wave emote I can preview without uploading.");
    assert(d.isAnimation === true, "not detected");
    assert(d.rig === "R15", "rig was " + d.rig);
    assert(d.kind === "wave", "kind was " + d.kind);
  });

  await check("detects an R6 walk cycle and honours the rig", () => {
    const d = animation.detect("Make an R6 walk cycle with a KeyframeSequence.");
    assert(d.isAnimation === true && d.rig === "R6", "rig was " + d.rig);
    assert(d.kind === "walk", "kind was " + d.kind);
  });

  await check("detects a sword swing", () => {
    const d = animation.detect("Add a sword swing animation for my combat system.");
    assert(d.isAnimation === true, "not detected");
    assert(d.kind === "swing", "kind was " + d.kind);
  });

  await check("ignores non-animation work", () => {
    assert(animation.detect("Fix my DataStore save bug").isAnimation === false, "DataStore flagged");
    assert(animation.detect("Make the door open with TweenService").isAnimation === false, "door flagged");
    assert(animation.detect("").isAnimation === false, "empty flagged");
  });

  await check("ignores camera/cutscene motion (TweenService, not joints)", () => {
    assert(animation.detect("Animate the camera along a spline for a cutscene").isAnimation === false, "camera flagged");
  });

  await check("builder uses real animation APIs and every R15 joint", () => {
    const src = animation.builderSource("R15");
    for (const api of ["KeyframeSequenceProvider", "RegisterKeyframeSequence", "KeyframeSequence",
      "Instance.new(\"Keyframe\")", "Instance.new(\"Pose\")", "Enum.PoseEasingStyle",
      "Enum.AnimationPriority", "LoadAnimation", "track.Looped", "Pose"]) {
      assert(src.indexOf(api) >= 0, "missing " + api);
    }
    for (const name of R15_NAMES) assert(src.indexOf(name) >= 0, "missing joint " + name);
    assert(src.indexOf("Right Shoulder") < 0, "R15 builder leaked an R6 joint name");
  });

  await check("builder for R6 lists R6 joints only", () => {
    const src = animation.builderSource("R6");
    for (const name of R6_NAMES) assert(src.indexOf(name) >= 0, "missing joint " + name);
    assert(src.indexOf("LeftElbow") < 0, "R6 builder leaked an R15 joint name");
  });

  await check("builder has balanced Luau blocks", () => {
    const src = animation.builderSource("R15");
    const openers = (src.match(/\bfunction\b|\bthen\b|\bdo\b/g) || []).length;
    const ends = (src.match(/\bend\b/g) || []).length;
    assert(openers === ends, "openers=" + openers + " ends=" + ends);
  });

  await check("guidance states the local-only preview limit", () => {
    const g = animation.guidance({ isAnimation: true, rig: "R15", kind: "wave" });
    assert(/does not replicate/i.test(g), "no replication caveat");
    assert(/rest pose/i.test(g), "no Pose rest-pose rule");
    assert(/rbxassetid/i.test(g), "no upload path");
    assert(/Weight/.test(g), "no pose weight");
    assert(g.indexOf("```lua") >= 0, "no reference code block");
  });

  await check("prompt injects the animation section only when asked", () => {
    const off = promptLib.buildSystemPrompt({ persona: {}, studio: null });
    assert(off.indexOf("Animation authoring") < 0, "section leaked into a normal prompt");
    const on = promptLib.buildSystemPrompt({
      persona: {},
      studio: null,
      animation: { isAnimation: true, rig: "R15", kind: "wave" }
    });
    assert(on.indexOf("Animation authoring") >= 0, "section missing");
    assert(on.indexOf("LeftAnkle") >= 0, "joint list missing");
  });

  await check("prompt stays inside MAX_PROMPT_CHARS with persona + animation", () => {
    const big = "x".repeat(4000);
    const p = promptLib.buildSystemPrompt({
      persona: { systemPrompt: big },
      studio: null,
      animation: { isAnimation: true, rig: "R15", kind: "dance" }
    });
    assert(p.length <= promptLib.MAX_PROMPT_CHARS, "length " + p.length);
  });

  console.log("");
  console.log((failed === 0 ? "PASS" : "FAIL") + " - " + passed + " passed, " + failed + " failed");
  process.exit(failed === 0 ? 0 : 1);
}

main();
