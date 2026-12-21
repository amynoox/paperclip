// Studio (STUDIO-0079): the retry reason of the provider wait lane (services/environment-provider-wait.ts), shared with
// the run-dispatch module, which counts it among the preparation waits (its wake-context).
export const ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON = "environment_provider_wait";
/**
 * The reason this server gave the wait of an ssh lease before it took the lane above. Nothing writes it any more: a
 * retry that was waiting when the server was upgraded still carries it, with its attempts and its answered question.
 */
export const FORMER_SSH_LEASE_OUTAGE_RETRY_REASON = "ssh_lease_outage_wait";
