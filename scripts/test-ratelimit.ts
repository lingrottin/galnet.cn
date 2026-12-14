/**
 * The rate limiter, against a fake binding.
 *
 * The binding itself is only available in workerd, so what can be tested here
 * is the part that is ours: key selection, the 429 shape, and the fail-open
 * behaviour when the binding throws.
 */
import { enforceRateLimit, LIMIT, PERIOD } from "../src/lib/api/ratelimit.ts";

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, extra = ""): void => {
  if (cond) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    fail++;
    console.log(`  FAIL ${name} ${extra}`);
  }
};

/** A binding that allows `allowed` calls per key, then refuses. */
function fake(allowed: number) {
  const counts = new Map<string, number>();
  const keys: string[] = [];
  return {
    keys,
    async limit({ key }: { key: string }) {
      keys.push(key);
      const n = (counts.get(key) ?? 0) + 1;
      counts.set(key, n);
      return { success: n <= allowed };
    },
  };
}

const req = (ip?: string): Request =>
  new Request("https://galnet.cn/api/articles", {
    headers: ip ? { "cf-connecting-ip": ip } : {},
  });

console.log("under the limit");
{
  const limiter = fake(LIMIT);
  const res = await enforceRateLimit(req("1.2.3.4"), limiter);
  check("allows the first request", res === null);
  check("keys on the client IP", limiter.keys[0] === "1.2.3.4", limiter.keys[0]);
}

console.log("\nover the limit");
{
  const limiter = fake(2);
  await enforceRateLimit(req("5.6.7.8"), limiter);
  await enforceRateLimit(req("5.6.7.8"), limiter);
  const res = await enforceRateLimit(req("5.6.7.8"), limiter);
  check("returns 429", res?.status === 429, String(res?.status));
  check(
    "sets Retry-After",
    res?.headers.get("Retry-After") === String(PERIOD),
    res?.headers.get("Retry-After") ?? "none",
  );
  const body = (await res!.json()) as { error: { code: string; retry_after: number } };
  check("code is rate_limited", body.error.code === "rate_limited");
  check(
    "retry_after is the window",
    body.error.retry_after === PERIOD,
    String(body.error.retry_after),
  );
  check("not cached", res?.headers.get("Cache-Control") === "no-store");
}

console.log("\ndistinct clients are independent");
{
  const limiter = fake(1);
  await enforceRateLimit(req("9.9.9.9"), limiter);
  const other = await enforceRateLimit(req("10.10.10.10"), limiter);
  check("another IP is unaffected", other === null);
  const same = await enforceRateLimit(req("9.9.9.9"), limiter);
  check("the original IP is still limited", same?.status === 429, String(same?.status));
}

console.log("\nno binding, or a broken one");
{
  check(
    "absent limiter allows everything",
    (await enforceRateLimit(req("1.1.1.1"), undefined)) === null,
  );
  const broken = {
    async limit() {
      throw new Error("binding exploded");
    },
  };
  check("a throwing limiter fails open", (await enforceRateLimit(req("1.1.1.1"), broken)) === null);
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
