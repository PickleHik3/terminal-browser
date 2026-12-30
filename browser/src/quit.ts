import { app } from "electron";

let started = false;
app.on("before-quit", () => {
  started = true;
});

/** Exits the app. It destroys every page's window first, which must not look like the pages closing themselves. */
export function quit(code: number) {
  started = true;
  app.exit(code);
}

export function quitting(): boolean {
  return started;
}
