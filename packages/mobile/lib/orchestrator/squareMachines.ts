import type { HostedProject } from "../hostedRows";
import { machineAppearance, type MachineSymbol } from "../machineAppearance";

export type SquareMachine = { name: string; symbol: MachineSymbol };

/** "Priya's MacBook Pro" as "MacBook Pro": a square has room for one or two words. */
const withoutOwner = (name: string) => name.replace(/^.+?['’]s\s+(?=\S)/, "");

/** Where each square's orchestrator runs, by machine. Empty while they all run in one place, which needs no telling. */
export function squareMachines(projects: readonly Pick<HostedProject, "hostId" | "hostName" | "hostAppearance">[]): ReadonlyMap<string, SquareMachine> {
	const hosts = new Map(projects.map((project) => [project.hostId, project]));
	if (hosts.size < 2) return new Map();
	const short = [...hosts.values()].map((host) => withoutOwner(host.hostName));
	return new Map([...hosts.values()].map((host, index) => [host.hostId, {
		name: short.filter((name) => name === short[index]).length > 1 ? host.hostName : short[index],
		symbol: machineAppearance({ id: host.hostId, name: host.hostName, appearance: host.hostAppearance }).symbol,
	}]));
}
