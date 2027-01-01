import { jsonArgumentsAreUnambiguous } from "./namespace-relay.mjs";

// LiteLLM's OpenAI stream consumer concatenates delta.content as a string.
export function mistralChatBody(body) {
  const raw = body.toString("utf8");
  let frame;
  try { frame = JSON.parse(raw); } catch { return { body }; }
  if (!Array.isArray(frame?.choices) || !jsonArgumentsAreUnambiguous(raw)) return { body };
  let changed = false;
  for (const choice of frame.choices) {
    const delta = choice?.delta;
    if (!Array.isArray(delta?.content)) continue;
    let text = "", reasoning = "";
    for (const part of delta.content) {
      if (part?.type === "text" && typeof part.text === "string") text += part.text;
      else if (part?.type === "thinking" && Array.isArray(part.thinking)) {
        for (const item of part.thinking) {
          if (typeof item?.text !== "string") return { body };
          reasoning += item.text;
        }
      } else return { body };
    }
    delta.content = text;
    if (reasoning && delta.reasoning_content == null) delta.reasoning_content = reasoning;
    changed = true;
  }
  return { body: changed ? Buffer.from(JSON.stringify(frame)) : body };
}
