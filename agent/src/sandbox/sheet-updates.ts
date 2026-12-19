import type { Env } from "../env";
import { sandbox } from "../worker/stores";
import type { SheetUpdate } from "./projects";

/**
 * The sheet queue: a finished run's tabs wait in R2 while this writes them to Google, so a
 * run's tool call never waits on Google. Each message names its agent; the agent's sandbox
 * holds the project's state and does the write. A write that fails goes back on the queue.
 */
export type SheetUpdateMessage = SheetUpdate & { agent: string };

/** How long a write waits before trying again, as when another write holds its sheet. */
export const RETRY_DELAY_SECONDS = 15;

export async function handleSheetUpdates(batch: MessageBatch<SheetUpdateMessage>, env: Env) {
  for (const message of batch.messages) {
    const { agent, project, run } = message.body;
    try {
      const outcome = await sandbox(env, agent).applySheetUpdate({ project, run });
      if (outcome.ok) message.ack();
      else {
        console.warn(`sheet update ${agent}/${project}/${run}: ${outcome.error}`);
        message.retry({ delaySeconds: RETRY_DELAY_SECONDS });
      }
    } catch (err) {
      console.error(`sheet update ${agent}/${project}/${run} failed:`, err);
      message.retry({ delaySeconds: RETRY_DELAY_SECONDS });
    }
  }
}
