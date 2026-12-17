import { describe, expect, it } from "vitest";
import { redact, unredact } from "./redact.js";

describe("unredact", () => {
  const message = "Connect with postgres://admin:hunter2@db.internal/app and the key\nsk-ant-api03-abcdefghijklmnopqrstuvwxyz";
  const stored = redact(message).text;

  it("reads the original back from a copy that holds it alone, or between notes set off by blank lines", () => {
    expect(stored).toBe("Connect with postgres://admin:[redacted:url-credentials]@db.internal/app and the key\n[redacted:anthropic-key]");
    expect(unredact(stored, message)).toBe(message);
    expect(unredact(stored, `A note first.\n\n${message}\n\nAttached file (open with the Read tool):\n- /tmp/a.png`)).toBe(message);
  });

  it("reads back a message of any length, such as a pasted log", () => {
    const log = `${message}\n\n${"A line of the log.\n".repeat(20_000)}`;
    expect(unredact(redact(log).text, `A note first.\n\n${log}`)).toBe(log);
  });

  it("finds nothing in a copy that doesn't hold the original whole", () => {
    expect(unredact(stored, message.replace("db.internal", "db.elsewhere"))).toBeNull();
    expect(unredact(stored, `Prefix${message}`)).toBeNull();
    expect(unredact(stored, "Something else entirely.")).toBeNull();
  });
});
