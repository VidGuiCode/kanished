// DeviceError is a failure of an operation on what this browser keeps: the AI apps and the list of the
// person's boards. code is one of api/messages.ts; the message is the code again and never holds a name
// or a secret. text is the server's own sentence, only where the person needs it (how long to wait);
// roomId is the board it happened on; unsure is AiFailure's (device/ai.ts).
export class DeviceError extends Error {
  readonly code: string;
  readonly roomId?: string;
  readonly text?: string;
  readonly unsure?: true;

  constructor(code: string, more: { roomId?: string; text?: string; unsure?: true } = {}) {
    super(code);
    this.name = "DeviceError";
    this.code = code;
    this.roomId = more.roomId;
    this.text = more.text;
    this.unsure = more.unsure;
  }
}
