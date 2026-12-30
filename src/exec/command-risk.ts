/** What a command line could do beyond the project, judged by its text alone. */
export type CommandRisk = "destructive" | "network" | undefined;

const DESTRUCTIVE: readonly RegExp[] = [
  /\brm\s+(?:-\S+\s+)*(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|-r\s+-f|-f\s+-r|--recursive\s+--force|--force\s+--recursive)/i,
  /\bfind\b.*\s-delete\b/,
  /\bgit\s+(?:clean\s+(?:-\S+\s+)*-[a-z]*f|reset\s+(?:\S+\s+)*--hard)/i,
  /\b(?:sudo|mkfs(?:\.\w+)?|shutdown|reboot)\b/,
  /\b(?:terraform|tofu)\s+(?:apply|destroy)\b/,
  /\bkubectl\s+delete\b/,
  /\b(?:npm|yarn|pnpm|bun|cargo)\s+publish\b/,
  // Writing to a raw disk.
  /\bdd\b.*\bof=\/dev\//,
  />\s*\/dev\/(?:r?disk|sd|hd|vd|nvme|mmcblk)/,
  /\bdiskutil\s+(?:erase|zero|secureErase|partition|reformat)/i,
];

const NETWORK: readonly RegExp[] = [
  /\b(?:curl|wget|ssh|scp|sftp|ftp|telnet|nc|ncat)\b/,
  /\bgit\s+(?:clone|fetch|pull|push)\b/,
  /\b(?:npm\s+install|(?:yarn|pnpm)\s+(?:add|install))\b/,
];

export function commandRisk(command: string): CommandRisk {
  if (DESTRUCTIVE.some((pattern) => pattern.test(command))) return "destructive";
  if (NETWORK.some((pattern) => pattern.test(command))) return "network";
  return undefined;
}

const SECRET_MATERIAL: readonly RegExp[] = [
  /(?:^|[\s"'=/:<>(@])(?:\.env(?:\.[\w-]+)?|\.npmrc|\.netrc|\.pgpass|\.git-credentials|id_(?:rsa|dsa|ecdsa|ed25519)[\w.-]*)(?=$|[\s"'|;&<>)])/i,
  /(?:^|[\s"'=/:<>(@~])\.(?:aws|gnupg|kube|ssh)(?=$|[\s"'/|;&<>)])/i,
  /\.docker\/config\.json|\.config\/gcloud\b|\bcredentials\.(?:db|json)\b/i,
  /\bgpg\b.*--export-secret/,
  /[\w-]\.(?:pem|p12|pfx|keystore)\b/i,
  /\bsecurity\s+(?:find|dump|export)-/,
];

export function mentionsSecretMaterial(command: string): boolean {
  return SECRET_MATERIAL.some((pattern) => pattern.test(command));
}
