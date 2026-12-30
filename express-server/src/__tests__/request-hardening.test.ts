import { Writable } from "node:stream";
import express from "express";
import pino from "pino";
import pinoHttp from "pino-http";
import request from "supertest";
import { REDACTION_PATHS } from "tttc-common/logger";
import { describe, expect, it } from "vitest";

describe("request log redaction", () => {
  it("never writes credentials from headers to the log", async () => {
    let output = "";
    const stream = new Writable({
      write(chunk, _encoding, done) {
        output += chunk;
        done();
      },
    });
    const logger = pino({ redact: { paths: REDACTION_PATHS } }, stream);
    const app = express();
    app.use(pinoHttp({ logger }));
    app.get("/", (_req, res) => {
      res.setHeader("Set-Cookie", "session=cookie-secret-out");
      res.send("ok");
    });

    await request(app)
      .get("/")
      .set("Authorization", "Bearer bearer-secret")
      .set("Cookie", "session=cookie-secret-in")
      .set("X-OpenAI-API-Key", "openai-secret");

    expect(output).toContain("request completed");
    expect(output).not.toMatch(/bearer-secret|cookie-secret|openai-secret/);
  });
});
