// @vitest-environment node
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { proxy } from "../proxy";

describe("API proxy", () => {
  let backend: Server;
  let status = 200;
  let received = { method: "", body: "", authorization: "" };

  beforeAll(async () => {
    backend = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      received = {
        method: req.method ?? "",
        body: Buffer.concat(chunks).toString(),
        authorization: req.headers.authorization ?? "",
      };
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status }));
    });
    await new Promise<void>((resolve) => backend.listen(0, resolve));
    const { port } = backend.address() as AddressInfo;
    vi.stubEnv("PIPELINE_EXPRESS_URL", `http://localhost:${port}`);
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    backend.close();
  });

  it.each([
    200, 400, 401, 403, 429,
  ])("passes a %i response through for POST requests", async (expected) => {
    status = expected;
    const response = await proxy(
      new NextRequest("http://localhost/api/feedback", {
        method: "POST",
        headers: { Authorization: "Bearer token" },
        body: JSON.stringify({ text: "hello" }),
      }),
    );

    expect(response.status).toBe(expected);
    expect(received).toEqual({
      method: "POST",
      body: '{"text":"hello"}',
      authorization: "Bearer token",
    });
  });

  it("forwards GET requests without a body", async () => {
    status = 200;
    const response = await proxy(
      new NextRequest("http://localhost/api/user/limits"),
    );
    expect(response.status).toBe(200);
    expect(received).toMatchObject({ method: "GET", body: "" });
  });
});
