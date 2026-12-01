const COALESCE_MS = 25;

export interface TextFieldReporterOptions {
  send(focused: boolean): Promise<unknown>;
  schedule?(run: () => void): void;
}

/**
 * Turns "a text field in the page has focus" into calls to the terminal, only while the pane is
 * focused and the browser is showing. A pane that loses focus or hides is assumed to have dropped
 * the field itself, so nothing is sent for that; the field is announced again when it returns.
 */
export class TextFieldReporter {
  private field = false;
  private paneFocused = true;
  private visible = true;
  private sent = false;
  private sending = false;
  private scheduled = false;
  private readonly send: (focused: boolean) => Promise<unknown>;
  private readonly schedule: (run: () => void) => void;

  constructor(options: TextFieldReporterOptions) {
    this.send = options.send;
    this.schedule = options.schedule ?? ((run) => void setTimeout(run, COALESCE_MS));
  }

  setField(focused: boolean) {
    if (this.field === focused) return;
    this.field = focused;
    this.request();
  }

  setPaneFocused(focused: boolean) {
    if (this.paneFocused === focused) return;
    this.paneFocused = focused;
    this.gateChanged();
  }

  setVisible(visible: boolean) {
    if (this.visible === visible) return;
    this.visible = visible;
    this.gateChanged();
  }

  private gateChanged() {
    if (!this.open()) this.sent = false;
    this.request();
  }

  private open(): boolean {
    return this.paneFocused && this.visible;
  }

  private request() {
    if (this.scheduled) return;
    this.scheduled = true;
    this.schedule(() => {
      this.scheduled = false;
      this.flush();
    });
  }

  private flush() {
    if (this.sending) return;
    if (!this.open()) {
      this.sent = false;
      return;
    }
    if (this.field === this.sent) return;
    this.sent = this.field;
    this.sending = true;
    this.send(this.sent)
      .catch(() => {})
      .finally(() => {
        this.sending = false;
        this.flush();
      });
  }
}
