import { it } from "vite-plus/test";
import { getSchema } from "better-auth/db";
import { createFreshbosAuth } from "./better-auth";
it("dump", () => {
  const auth = createFreshbosAuth({
    db: {} as never,
    origin: "https://books.example.com",
    secret: "x".repeat(40),
  });
  const s = getSchema(auth.options as never);
  for (const [name, t] of Object.entries(s)) {
    process.stdout.write("\nTABLE " + name);
    for (const [f, a] of Object.entries((t as any).fields))
      process.stdout.write(
        "\n   " + f + " " + JSON.stringify(a, (k, v) => (typeof v === "function" ? "fn" : v)),
      );
  }
});
