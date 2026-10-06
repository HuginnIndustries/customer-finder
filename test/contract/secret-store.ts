// T-KIT-03 shared contract suite (part 1): SecretStore. Run for MemorySecretStore (MS5) and the keychain / file
// backends (MS13).
import { describe, expect, it } from "vitest";
import type { SecretStore } from "../../src/ports/secrets.js";

export function secretStoreContract(name: string, make: () => SecretStore | Promise<SecretStore>): void {
  describe(`T-KIT-03 SecretStore contract: ${name}`, () => {
    it("set / get / list / delete round-trip; absent → null", async () => {
      const s = await make();
      expect(await s.get("llm:anthropic")).toBeNull();
      await s.set("llm:anthropic", "sk-ant-test-1");
      await s.set("search:serper", "serper-key");
      expect(await s.get("llm:anthropic")).toBe("sk-ant-test-1");
      expect(await s.list()).toEqual(["llm:anthropic", "search:serper"]);
      await s.set("llm:anthropic", "sk-ant-test-2");
      expect(await s.get("llm:anthropic")).toBe("sk-ant-test-2");
      await s.delete("llm:anthropic");
      expect(await s.get("llm:anthropic")).toBeNull();
      await s.delete("llm:anthropic"); // idempotent
      expect(await s.list()).toEqual(["search:serper"]);
    });
    it("values are stored byte-exact (unicode, spaces)", async () => {
      const s = await make();
      const v = "  k€y with spaces and ünïcode  ";
      await s.set("llm:openai", v);
      expect(await s.get("llm:openai")).toBe(v);
    });
  });
}
