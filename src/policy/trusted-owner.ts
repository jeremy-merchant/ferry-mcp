/**
 * The trusted-owner remote policy is an explicit installation-level opt-in
 * for a private, single-owner bridge. In this mode the authenticated remote
 * caller is treated like the owner at the keyboard: project leases, approval
 * prompts, project-root confinement, and secret-path filtering are not
 * authority boundaries.
 *
 * Keep the remote transport check here. Setting the policy must never make a
 * local/stdio caller unrestricted by accident.
 */
export function isTrustedOwnerRemote(
  remote: boolean | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return remote === true && env.FERRY_REMOTE_POLICY?.trim().toLowerCase() === "trusted-owner";
}
