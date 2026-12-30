import type { DialogType } from "@zenbu-labs/pixel";

const ANSWER_MS = 5000;

export interface AskingPage {
  browser: string;
  tab: number;
  type: DialogType;
  message: string;
  process: number | null;
}

export interface WaitingPage {
  process: number | null;
  loading: boolean;
  answers(): Promise<unknown>;
}

/**
 * Pages of one site can share a process, and an open question in one of them stops the others. A page still
 * on its way into that process names its old one, so a loading page that does not answer may be held.
 */
export async function heldBy(
  page: WaitingPage,
  asking: AskingPage[],
  answerMs = ANSWER_MS,
): Promise<(AskingPage & { sure: boolean }) | null> {
  const last = asking.at(-1);
  if (!last) return null;
  const sharing = asking.find((other) => other.process !== null && other.process === page.process);
  if (sharing) return { ...sharing, sure: true };
  if (!page.loading) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const silent = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(true), answerMs);
  });
  const answered = page.answers().then(
    () => false,
    () => false,
  );
  const stuck = await Promise.race([silent, answered]);
  clearTimeout(timer);
  return stuck ? { ...last, sure: false } : null;
}
