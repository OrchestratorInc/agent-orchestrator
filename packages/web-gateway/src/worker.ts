import { DurableObject } from "cloudflare:workers";
import { createGateway, type Vault } from "./app";
import { readConfig, type GatewayEnv } from "./config";
import { failure } from "./http";
import { SessionVault } from "./vault";
import type { Grant } from "./workos";

type Env = GatewayEnv & { ASSETS: Fetcher; SESSIONS: DurableObjectNamespace<Session> };

export class Session extends DurableObject<Env> implements Vault {
	private readonly vault: SessionVault;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.vault = new SessionVault(ctx.storage, readConfig(env));
	}

	open(grant: Grant) { return this.vault.open(grant); }
	account() { return this.vault.account(); }
	close() { return this.vault.close(); }
	credential() { return this.vault.credential(); }
	listMachines() { return this.vault.listMachines(); }
	connectMachine(hostId: string) { return this.vault.connectMachine(hostId); }
	machineTarget(hostId: string) { return this.vault.machineTarget(hostId); }
	distrustMachine(hostId: string) { return this.vault.distrustMachine(hostId); }
	pairMachine(input: Parameters<Vault["pairMachine"]>[0]) { return this.vault.pairMachine(input); }
	renameMachine(hostId: string, label: string) { return this.vault.renameMachine(hostId, label); }
	createPreviews(hostId: string, sessionIds: string[]) { return this.vault.createPreviews(hostId, sessionIds); }
	preview(id: string) { return this.vault.preview(id); }
	alarm() { return this.vault.expireIfIdle(); }
}

export default {
	async fetch(request, env) {
		try {
			const gateway = createGateway({
				config: readConfig(env),
				vault: (name) => env.SESSIONS.get(env.SESSIONS.idFromName(name)) as unknown as Vault,
				assets: (assetRequest) => env.ASSETS.fetch(assetRequest),
				fetch: (input, init) => fetch(input, init),
			});
			return await gateway(request);
		} catch (error) {
			console.error("gateway request failed", error instanceof Error ? `${error.name}: ${error.message}` : "unknown error");
			return failure(500, "internal_error", "Something went wrong. Try again.");
		}
	},
} satisfies ExportedHandler<Env>;
