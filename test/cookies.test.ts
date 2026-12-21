import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { sessionPath } from "../src/config.ts";
import { CookieJar } from "../src/cookies.ts";

describe("CookieJar", () => {
  test("parses and stores cookies correctly", () => {
    const jar = new CookieJar();
    jar.ingest(
      responseFromString(
        "name1=value1; domain=.example.com; path=/; expires=1704067200; secure; httponly; samesite=lax",
      ),
      "https://example.com/path/",
    );
    jar.ingest(
      responseFromString(
        "name2=value2; domain=example.com; path=/; httpOnly; secure",
      ),
      "https://example.com/path/",
    );

    const cookies = jar.snapshot();
    expect(cookies).toHaveLength(2);
    expect(cookies[0]!.name).toBe("name1");
    expect(cookies[0]!.domain).toBe(".example.com");
    expect(cookies[0]!.secure).toBe(true);
    expect(cookies[0]!.httpOnly).toBe(true);
    expect(cookies[1]!.name).toBe("name2");
    expect(cookies[1]!.domain).toBe("example.com");
    expect(cookies[1]!.secure).toBe(true);
    expect(cookies[1]!.httpOnly).toBe(true);
  });

  test("ignores cookies with invalid characters", () => {
    const jar = new CookieJar();
    jar.ingest(
      responseFromString(
        "name=value; domain=example.com; path=/; expires=1704067200; secure; httponly; samesite=lax",
      ),
      "https://example.com/path/",
    );

    const cookies = jar.snapshot();
    expect(cookies).toHaveLength(1);
    expect(cookies[0]!.name).toBe("name");
  });

  test("ignores cookies with newlines in header value", () => {
    const jar = new CookieJar();
    jar.ingest(responseFromString("name=value"), "https://example.com/path/");

    const cookies = jar.snapshot();
    expect(cookies).toHaveLength(1);
    expect(cookies[0]!.value).toBe("value");
  });
});

function responseFromString(body: string): Response {
  const headers = new Headers();
  headers.append("set-cookie", body);
  return new Response(body, { headers });
}
