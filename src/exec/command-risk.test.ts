import { describe, expect, it } from "vitest";
import { commandRisk, mentionsSecretMaterial } from "./command-risk.js";
import { summarizeOutput } from "./output.js";

describe("commandRisk", () => {
  it.each([
    "terraform destroy -auto-approve", "kubectl delete ns prod", "npm publish", "git reset --hard HEAD~3",
    "rm -r -f build", "rm --recursive --force build", "git clean -d -f", "dd if=x of=/dev/disk4",
  ])("treats as destructive: %s", (command) => expect(commandRisk(command)).toBe("destructive"));

  it.each(["curl x", "FOO=1 /usr/bin/ssh host", "a && git push", "pnpm install"])(
    "treats as network: %s", (command) => expect(commandRisk(command)).toBe("network"));

  it.each(["git reset HEAD a.txt", "rm a.txt", "npm test", "terraform plan", "kubectl get pods", "dd if=a of=b"])(
    "lets through: %s", (command) => expect(commandRisk(command)).toBeUndefined());
});

describe("mentionsSecretMaterial", () => {
  it("tells secret files from code that merely looks similar", () => {
    for (const command of ["cat .env", "node --env-file=.env x", "cat ~/.kube/config", "cat a.pem"]) {
      expect(mentionsSecretMaterial(command), command).toBe(true);
    }
    for (const command of ["node -e process.env", "cat src/token.ts", "cat env"]) {
      expect(mentionsSecretMaterial(command), command).toBe(false);
    }
  });
});

describe("summarizeOutput", () => {
  it("never cuts a character in half", () => {
    for (let head = 10; head < 14; head++) {
      const { text, truncated } = summarizeOutput(Buffer.from("가".repeat(100)), head, 10);
      expect(truncated).toBe(true);
      expect(text).not.toContain("\ufffd");
    }
  });
});
