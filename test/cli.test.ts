import { expect, spyOn, test } from "bun:test";
import { main } from "../src/cli";

async function readWith(responses: Array<Response | Error>) {
  const respond = Object.assign(
    async () => {
      const next = responses.shift();
      if (!next) throw new Error("Unexpected extra request");
      if (next instanceof Error) throw next;
      return next;
    },
    { preconnect: globalThis.fetch.preconnect },
  );
  const fetchMock = spyOn(globalThis, "fetch").mockImplementation(respond);
  const output = spyOn(console, "log").mockImplementation(() => {});
  try {
    await main(["topics", "--url", "http://127.0.0.1:7341", "--json"]);
    return {
      requests: fetchMock.mock.calls.length,
      output: output.mock.calls[0]?.[0],
    };
  } catch (error) {
    return { requests: fetchMock.mock.calls.length, error };
  } finally {
    fetchMock.mockRestore();
    output.mockRestore();
  }
}

test("HTML access errors retain HTTP status without retrying", async () => {
  const result = await readWith([
    new Response("<html>Forbidden</html>", { status: 403 }),
  ]);
  expect(result.requests).toBe(1);
  expect(result.error).toMatchObject({ message: "HTTP 403", status: 403 });
});

test("JSON API errors retain their message, status and details", async () => {
  const result = await readWith([
    Response.json(
      { error: "Version conflict", details: { current_version: 2 } },
      { status: 409 },
    ),
  ]);
  expect(result.requests).toBe(1);
  expect(result.error).toMatchObject({
    message: "Version conflict",
    status: 409,
    details: { current_version: 2 },
  });
});

test("malformed successful responses do not repeat a completed request", async () => {
  const result = await readWith([new Response("not JSON")]);
  expect(result.requests).toBe(1);
  expect(result.error).toMatchObject({
    message: "Server returned invalid JSON",
    status: 200,
  });
});

test("permanent server errors do not retry", async () => {
  const result = await readWith([
    new Response("Internal server error", { status: 500 }),
  ]);
  expect(result.requests).toBe(1);
  expect(result.error).toMatchObject({ message: "HTTP 500", status: 500 });
});

test("temporary HTTP errors and transport failures can recover", async () => {
  for (const failure of [
    new Response("Unavailable", { status: 503 }),
    new TypeError("Connection reset"),
  ]) {
    const result = await readWith([failure, Response.json({ items: [] })]);
    expect(result.requests).toBe(2);
    expect(result.error).toBeUndefined();
    expect(JSON.parse(result.output)).toEqual({ items: [] });
  }
});

test("temporary HTTP errors stop after three attempts and retain their final status", async () => {
  const result = await readWith(
    Array.from(
      { length: 3 },
      () => new Response("Unavailable", { status: 503 }),
    ),
  );
  expect(result.requests).toBe(3);
  expect(result.error).toMatchObject({ message: "HTTP 503", status: 503 });
});
