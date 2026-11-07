"use strict";
/**
 * Nexora AI - Roblox animation authoring support.
 *
 * Roblox animations are joint-local KeyframeSequences, not world-space motion,
 * and the joint names differ per rig (R15 vs R6). Models routinely get this
 * wrong, so when a request is about animation we inject an authoritative
 * reference into the system prompt: exact joint sets, Pose semantics, the
 * local-only preview path (KeyframeSequenceProvider:RegisterKeyframeSequence),
 * and a small, correct builder module the model can hand to the user.
 *
 * Everything here is deterministic and testable; nothing is guessed at runtime.
 */

const R15_JOINTS = [
  { name: "Root", chain: "HumanoidRootPart > LowerTorso" },
  { name: "Waist", chain: "LowerTorso > UpperTorso" },
  { name: "Neck", chain: "UpperTorso > Head" },
  { name: "LeftShoulder", chain: "UpperTorso > LeftUpperArm" },
  { name: "LeftElbow", chain: "LeftUpperArm > LeftLowerArm" },
  { name: "LeftWrist", chain: "LeftLowerArm > LeftHand" },
  { name: "RightShoulder", chain: "UpperTorso > RightUpperArm" },
  { name: "RightElbow", chain: "RightUpperArm > RightLowerArm" },
  { name: "RightWrist", chain: "RightLowerArm > RightHand" },
  { name: "LeftHip", chain: "LowerTorso > LeftUpperLeg" },
  { name: "LeftKnee", chain: "LeftUpperLeg > LeftLowerLeg" },
  { name: "LeftAnkle", chain: "LeftLowerLeg > LeftFoot" },
  { name: "RightHip", chain: "LowerTorso > RightUpperLeg" },
  { name: "RightKnee", chain: "RightUpperLeg > RightLowerLeg" },
  { name: "RightAnkle", chain: "RightLowerLeg > RightFoot" }
];

/* R6 joint names contain spaces and are case-sensitive in a KeyframeSequence. */
const R6_JOINTS = [
  { name: "RootJoint", chain: "HumanoidRootPart > Torso" },
  { name: "Neck", chain: "Torso > Head" },
  { name: "Right Shoulder", chain: "Torso > Right Arm" },
  { name: "Left Shoulder", chain: "Torso > Left Arm" },
  { name: "Right Hip", chain: "Torso > Right Leg" },
  { name: "Left Hip", chain: "Torso > Left Leg" }
];

const RIGS = { R15: R15_JOINTS, R6: R6_JOINTS };

const MOTION_WORDS = [
  "wave", "dance", "walk", "walking", "run", "running", "sprint", "jump", "jumping",
  "idle", "sit", "sitting", "crouch", "punch", "kick", "swing", "slash", "attack",
  "emote", "taunt", "flip", "spin", "gesture", "nod", "shrug", "fall", "death", "ragdoll"
];

const STRONG = new RegExp(
  "\\b(animat(e|ed|ing|ion|ions|or)|keyframe(sequence)?s?|motor6d|emote|emotes|" +
  "animation ?id|pose|poses|mocap|tween ?rig)\\b",
  "i"
);

const BUILD_VERB = /\b(make|making|create|creating|build|building|add|adding|need|want|design|designing|author|record|play|loop)\b/i;

function detect(text) {
  const raw = String(text || "");
  if (!raw.trim()) return { isAnimation: false };
  // Camera / cutscene "animation" is TweenService work, not joint animation.
  const cameraOnly = /\b(camera|cutscene|screen|gui|ui)\b/i.test(raw) &&
    !/\b(humanoid|character|rig|motor6d|keyframe|joint|emote)\b/i.test(raw);
  if (cameraOnly) return { isAnimation: false };

  const strong = STRONG.test(raw);
  const motion = new RegExp("\\b(" + MOTION_WORDS.join("|") + ")\\b", "i").test(raw) && BUILD_VERB.test(raw);
  if (!strong && !motion) return { isAnimation: false };

  const rig = /\br6\b|classic rig|blocky (rig|character)|r6 rig/i.test(raw) ? "R6" : "R15";

  const NORMALISE = { walking: "walk", running: "run", jumping: "jump", sitting: "sit" };
  let kind = "custom";
  for (const word of MOTION_WORDS) {
    if (new RegExp("\\b" + word + "\\b", "i").test(raw)) { kind = NORMALISE[word] || word; break; }
  }

  return { isAnimation: true, rig, kind };
}

function jointLines(rig) {
  return RIGS[rig === "R6" ? "R6" : "R15"].map((j) => "- " + j.name + "  (" + j.chain + ")").join("\n");
}

/**
 * The reference builder: builds a KeyframeSequence at runtime, registers it for
 * local preview and plays it. Returned to the model as ground truth so it can
 * adapt poses instead of inventing API calls.
 */
function builderSource(rig) {
  const jointNames = RIGS[rig === "R6" ? "R6" : "R15"].map((j) => j.name);
  return [
    "-- AnimationFactory: build + play a KeyframeSequence without uploading it.",
    "-- spec = { name, loop, priority, hipHeight, fadeTime, speed, keyframes = {",
    "--   { time = 0, easing = Enum.PoseEasingStyle.Cubic, direction = Enum.PoseEasingDirection.InOut,",
    "--     poses = { Waist = CFrame.Angles(0, 0.2, 0) } }, ... } }",
    "-- Poses are joint-local: identity CFrame = the rig's rest pose.",
    "-- " + (rig === "R6" ? "R6" : "R15") + " joint names: " + jointNames.join(", "),
    "local KeyframeSequenceProvider = game:GetService(\"KeyframeSequenceProvider\")",
    "",
    "local AnimationFactory = {}",
    "",
    "function AnimationFactory.build(spec)",
    "\tlocal sequence = Instance.new(\"KeyframeSequence\")",
    "\tsequence.Name = spec.name or \"NexoraAnimation\"",
    "\tsequence.Loop = spec.loop == true",
    "\tsequence.Priority = spec.priority or Enum.AnimationPriority.Action",
    "\tif spec.hipHeight then",
    "\t\tsequence.AuthoredHipHeight = spec.hipHeight",
    "\tend",
    "",
    "\tfor _, frame in ipairs(spec.keyframes or {}) do",
    "\t\tlocal keyframe = Instance.new(\"Keyframe\")",
    "\t\tkeyframe.Name = frame.name or (\"Keyframe\" .. tostring(frame.time))",
    "\t\tkeyframe.Time = frame.time or 0",
    "\t\tkeyframe.EasingStyle = frame.easing or Enum.PoseEasingStyle.Cubic",
    "\t\tkeyframe.EasingDirection = frame.direction or Enum.PoseEasingDirection.InOut",
    "\t\tfor jointName, poseCFrame in pairs(frame.poses or {}) do",
    "\t\t\tlocal pose = Instance.new(\"Pose\")",
    "\t\t\tpose.Name = jointName",
    "\t\t\tpose.CFrame = poseCFrame",
    "\t\t\tpose.Weight = (frame.weights and frame.weights[jointName]) or 1",
    "\t\t\tpose.Parent = keyframe",
    "\t\tend",
    "\t\tkeyframe.Parent = sequence",
    "\tend",
    "",
    "\tlocal contentId = KeyframeSequenceProvider:RegisterKeyframeSequence(sequence)",
    "\tlocal animation = Instance.new(\"Animation\")",
    "\tanimation.Name = sequence.Name",
    "\tanimation.AnimationId = contentId",
    "\treturn animation, sequence",
    "end",
    "",
    "function AnimationFactory.play(character, spec)",
    "\tlocal humanoid = character:FindFirstChildOfClass(\"Humanoid\")",
    "\tif not humanoid then",
    "\t\treturn nil",
    "\tend",
    "\tlocal animator = humanoid:FindFirstChildOfClass(\"Animator\") or humanoid:WaitForChild(\"Animator\")",
    "\tlocal animation = AnimationFactory.build(spec)",
    "\tlocal track = animator:LoadAnimation(animation)",
    "\ttrack.Priority = spec.priority or Enum.AnimationPriority.Action",
    "\ttrack.Looped = spec.loop == true",
    "\ttrack:Play(spec.fadeTime or 0.15, 1, spec.speed or 1)",
    "\treturn track, animation",
    "end",
    "",
    "return AnimationFactory"
  ].join("\n");
}

function guidance(intent) {
  const rig = intent && intent.rig === "R6" ? "R6" : "R15";
  const other = rig === "R6" ? "R15" : "R6";
  return [
    "## Animation authoring - apply these facts exactly",
    "The user asked for an animation" + (intent && intent.kind && intent.kind !== "custom" ? " (" + intent.kind + ")" : "") +
      " on a " + rig + " rig. Build joint animation, not world-space movement.",
    "- A Pose.CFrame is relative to that joint's REST pose (identity CFrame = rest). Never put world CFrames,",
    "  HumanoidRootPart offsets, velocity or TweenService part motion into a Pose.",
    "- " + rig + " joint names for Pose.Name (exact, case-sensitive):",
    jointLines(rig),
    "- The other rig (" + other + ") uses different joint names; a sequence must stick to one rig's set.",
    "- KeyframeSequence: .Loop, .Priority (Enum.AnimationPriority), .AuthoredHipHeight (R15 only).",
    "  Keyframe: .Time in seconds (always include the final frame), .EasingStyle (Enum.PoseEasingStyle:",
    "  Linear, Constant, Cubic, Elastic, Bounce), .EasingDirection (In, Out, InOut). Pose: .Name, .CFrame, .Weight.",
    "- Preview with no upload: KeyframeSequenceProvider:RegisterKeyframeSequence(sequence) returns a content id",
    "  for Animation.AnimationId. That id is LOCAL ONLY - it does not replicate and is not saved, so it must be",
    "  registered on the client that plays it. For every player at once, publish the animation in Studio's",
    "  Animation Editor and use the uploaded rbxassetid:// id in an Animation instance.",
    "- Play with humanoid:WaitForChild(\"Animator\"):LoadAnimation(animation), then track:Play(fade, weight, speed);",
    "  set track.Priority and track.Looped; track:GetMarkerReachedSignal(name) for events; track.Stopped:Wait()",
    "  when code must continue afterwards; track:Stop(fade) instead of destroying. Humanoid:LoadAnimation is deprecated.",
    "- Load once and reuse. Never call LoadAnimation or Play on every frame; guard with track.IsPlaying.",
    "- Animation requests are still BUILD mode: give the complete module, its Explorer path, the spec that",
    "  describes the poses, and how to preview it (a Dummy rig or the player's character).",
    "",
    "Reference builder for this rig (adapt the poses, keep the API usage):",
    "```lua",
    builderSource(rig),
    "```"
  ].join("\n");
}

module.exports = {
  R15_JOINTS,
  R6_JOINTS,
  RIGS,
  detect,
  guidance,
  builderSource
};
