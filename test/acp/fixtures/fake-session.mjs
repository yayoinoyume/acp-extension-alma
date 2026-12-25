import { setTimeout as delay } from "node:timers/promises";

export function createFakeSession({ sessionId }) {
  let turns = 0;
  let closed = false;
  const timers = new Set();
  function clearTimers() {
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  }
  return {
    async prompt({ text, signal, onUpdate }) {
      turns += 1;
      if (closed) throw new Error("SESSION_CLOSED");
      if (text === "FAIL") throw new Error("FAKE_PROMPT_FAILURE");
      if (text === "STREAM") {
        const chunks = ["chunk-1", "chunk-2", "chunk-3"];
        for (const chunk of chunks) {
          await delay(5);
          await onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: chunk } });
        }
        return { stopReason: "end_turn" };
      }
      if (text === "SLOW") {
        await onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "slow-started" } });
        return await new Promise((resolve) => {
          let timer = null;
          const finish = (reason) => {
            if (timer) clearTimeout(timer);
            signal.removeEventListener("abort", onAbort);
            resolve({ stopReason: reason });
          };
          const onAbort = () => finish("cancelled");
          if (signal.aborted) {
            finish("cancelled");
            return;
          }
          timer = setTimeout(() => finish("end_turn"), 10000);
          signal.addEventListener("abort", onAbort, { once: true });
        });
      }
      if (text === "CANCEL_THROW") {
        return await new Promise((resolve, reject) => {
          const onAbort = () => reject(new Error("CANCELLED_BOOM"));
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener("abort", onAbort, { once: true });
        });
      }
      if (text === "LEAK") {
        const timer = setTimeout(() => {
          timers.delete(timer);
          onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "LEAKED" } }).catch(() => {});
        }, 30);
        timers.add(timer);
        return { stopReason: "end_turn" };
      }
      if (text === "REPLY_WITH_COMMAND") {
        await onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "/tool fixture/echo {\"message\":\"from-model\"}" } });
        return { stopReason: "end_turn" };
      }
      if (text === "MANY") {
        for (let i = 0; i < 100; i++) {
          await onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x".repeat(200) + "-" + i } });
        }
        return { stopReason: "end_turn" };
      }
      await onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "FAKE[" + sessionId + "]#" + turns + ": " + text } });
      return { stopReason: "end_turn" };
    },
    async cancel() {},
    async close() {
      closed = true;
      clearTimers();
    },
  };
}
