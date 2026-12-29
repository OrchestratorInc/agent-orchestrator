import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";

import { expect, it, vi } from "vitest";
import { LocalEngineUsage, readInventory, webInterval } from "./LocalEngineUsage";

const mocks = vi.hoisted(() => ({ report: vi.fn(), get: vi.fn(), post: vi.fn() }));
vi.mock("../../hooks/useUsageReport", () => ({ useUsageReport: mocks.report }));
vi.mock("../../lib/api-client", () => ({ apiClient: { GET: mocks.get, POST: mocks.post } }));
const installed = ["agy", "claude-code", "codex", "muse", "cursor", "copilot", "gemini", "unreal-agent"].map((id) => ({
	id,
	label: id.toUpperCase(),
	authStatus: id === "gemini" ? "configured" : "authorized",
}));
const base = {
	harness: "muse",
	model: "example",
	inputTokens: 10,
	cacheReadTokens: 1,
	cacheWriteTokens: 2,
	outputTokens: 3,
	costNanos: 0,
	events: 1,
	pricedEvents: 0,
};
function mount() {
	mocks.get.mockResolvedValue({ data: { installed } });
	render(
		<QueryClientProvider client={new QueryClient()}>
			<LocalEngineUsage />
		</QueryClientProvider>,
	);
}
it("leaves native balances to the original sections and reports automatic amounts only",async()=>{
 window.aoLocalReadings={router:vi.fn().mockResolvedValue({at:new Date().toISOString(),rows:[{label:"Shared account",unit:"USD",used:1189.83009,left:100.16991}]}),muse:vi.fn().mockResolvedValue({at:new Date().toISOString(),rows:[]}),copilot:vi.fn().mockResolvedValue({at:new Date().toISOString(),rows:[]}),release:vi.fn()};
 mocks.report.mockReturnValue({data:{rows:[base],sessions:[]}});
 mount();
 expect(await screen.findByText("8% left")).toBeVisible();
 expect(screen.getByText("92%")).toBeVisible();
 expect(screen.getByText(/100\.17 left/)).toBeVisible();
 expect(screen.getAllByRole("heading").map(h => h.textContent)).toEqual(["OpenRouter","MUSE","CURSOR","COPILOT","GEMINI"]);
 expect(screen.getAllByRole("progressbar")).toHaveLength(1);
 expect(screen.queryByText(/Record reading|Claude Code|AGY|CODEX/i)).toBeNull();
 expect(screen.getByText(/16 tokens/)).toBeVisible();
 delete window.aoLocalReadings;
});
it("rechecks an unknown Cursor result without overriding a sign-out", async () => {
	mocks.post.mockResolvedValue({ data: { agent: { id: "cursor", authStatus: "authorized" } } });
	mocks.get.mockResolvedValue({ data: { installed: [{ id: "cursor", authStatus: "unknown" }] } });
	expect((await readInventory())[0].authStatus).toBe("authorized");
	mocks.get.mockResolvedValue({ data: { installed: [{ id: "cursor", authStatus: "unauthorized" }] } });
	expect((await readInventory())[0].authStatus).toBe("unauthorized");
	expect(mocks.post).toHaveBeenCalledTimes(1);
});
it("keeps unknown on failure", async () => {
	mocks.get.mockResolvedValue({ data: { installed: [{ id: "cursor", authStatus: "unknown" }] } });
	mocks.post.mockRejectedValue(new Error());
	expect((await readInventory())[0].authStatus).toBe("unknown");
});
it("stops retrying after two inconclusive Cursor probes", async () => {
	mocks.post.mockClear().mockRejectedValue(new Error());
	mocks.get.mockResolvedValue({ data: { installed: [{ id: "cursor", authStatus: "unknown" }] } });
	const attempts = { current: 0 };
	for (let i = 0; i < 4; i++) await readInventory(attempts);
	expect(mocks.post).toHaveBeenCalledTimes(2);
});

it("dates a conclusive probe on repeated unknowns, and clears it at sign-out", async () => {
	const attempts = { current: 0 };
	mocks.get.mockResolvedValue({ data: { installed: [{ id: "cursor", authStatus: "unknown" }] } });
	mocks.post.mockResolvedValue({ data: { agent: { id: "cursor", authStatus: "authorized" } } });
	await readInventory(attempts);
	await readInventory(attempts);
	expect((await readInventory(attempts))[0]).toMatchObject({ authStatus: "authorized", previousCheck: expect.any(Number) });
	mocks.get.mockResolvedValue({ data: { installed: [{ id: "cursor", authStatus: "unauthorized" }] } });
	expect((await readInventory(attempts))[0]).toEqual({ id: "cursor", authStatus: "unauthorized" });
	expect(attempts).toEqual({ current: 0 });
});

it("drops previous readings when switching accounts, signing out or losing verification", async () => {
 const router=vi.fn().mockResolvedValue({at:new Date().toISOString(),rows:[{label:"Shared account",unit:"USD",used:75,left:25}]});
 window.aoLocalReadings={router,muse:vi.fn(),copilot:vi.fn(),release:vi.fn()};
 mocks.report.mockReturnValue({data:{rows:[],sessions:[]}});
 const client=new QueryClient();
 const view=(k:string)=><QueryClientProvider client={client}><LocalEngineUsage key={k}/></QueryClientProvider>;
 const data=(status:string)=>({data:{installed:[{id:"unreal-agent",label:"Engine "+status,authStatus:status}]}});
 mocks.get.mockResolvedValue(data("authorized"));
 const page=render(view("A"));
 expect(await screen.findByText("25% left")).toBeVisible();
 expect(router).toHaveBeenCalledTimes(1);
 router.mockImplementationOnce(()=>new Promise(()=>{}));
 void client.invalidateQueries({queryKey:["usage","provider"]});
 expect(await screen.findByText("Checking allowance…")).toBeVisible();
 expect(screen.queryByText("No allowance returned by the provider.")).toBeNull();
 expect(screen.queryByText("25% left")).toBeNull();
 for(const status of ["unknown","unauthorized"]){
 mocks.get.mockResolvedValue(data(status));
 page.rerender(view(status));
 expect(await screen.findByText("OpenRouter")).toBeVisible();
 expect(screen.queryByText("25% left")).toBeNull();
 }
 mocks.get.mockRejectedValue(new Error("offline"));
 page.rerender(view("B"));
 expect(await screen.findByRole("alert")).toBeVisible();
 expect(router).toHaveBeenCalledTimes(2); // initial and explicit refresh only
 delete window.aoLocalReadings;
});

it("keeps the engine heading and loading text during account and inventory checks",async()=>{
 const router=vi.fn().mockResolvedValue({at:new Date().toISOString(),rows:[{label:"Shared account",unit:"USD",used:75,left:25}]});
 window.aoLocalReadings={router,muse:vi.fn(),copilot:vi.fn(),release:vi.fn()};
 mocks.report.mockReturnValue({data:{rows:[],sessions:[]}});
 mocks.get.mockResolvedValue({data:{installed:installed.slice(-1)}});
 const client=new QueryClient();
 const view=(checking:boolean, revision=0)=><QueryClientProvider client={client}><LocalEngineUsage revision={revision} verifying={checking}/></QueryClientProvider>;
 const page=render(view(false));
 expect(await screen.findByText("25% left")).toBeVisible();
 page.rerender(view(true));
 expect(screen.getByText("Checking allowance…")).toBeVisible();
 expect(screen.getByText("OpenRouter")).toBeVisible();
 expect(screen.queryByText("25% left")).toBeNull();
 page.rerender(view(false));
 expect(await screen.findByText("25% left")).toBeVisible();
 let finish!:()=>void;
 mocks.get.mockImplementationOnce(()=>new Promise(resolve=>{finish=()=>resolve({data:{installed:installed.slice(-1)}})}));
 expect(router).toHaveBeenCalledTimes(1);
 page.rerender(view(false,60000));
 expect(await screen.findByText("Checking allowance…")).toBeVisible();
 expect(screen.queryByText("25% left")).toBeNull();
 expect(screen.getByText("OpenRouter")).toBeVisible();
 finish();
 expect(await screen.findByText("25% left")).toBeVisible();
 expect(router).toHaveBeenCalledTimes(2);
 delete window.aoLocalReadings;
});

it("renders subscription windows  once without manual readings",async()=>{
 const result=(rows:unknown[])=>vi.fn().mockResolvedValue({at:new Date().toISOString(),rows});
 window.aoLocalReadings={router:result([]),muse:result([{label:"Weekly",plan:"Muse Code Everyday Usage",used:12,left:88,unit:"%"}]),copilot:result([]),release:vi.fn()};
 mocks.report.mockReturnValue({data:{rows:[],sessions:[]}});
 mount();
 for(const label of ["88% left","Muse Code Everyday Usage"])expect(await screen.findByText(label)).toBeVisible();
 expect(screen.getByText(/interactive .*usage menu/)).toBeVisible();
 expect(screen.queryByText(/snapshot|record reading/i)).toBeNull();
 delete window.aoLocalReadings;
});

it("keeps web balances separate from CLI and shows no historical balance",async()=>{
 const result=vi.fn().mockResolvedValue({at:new Date().toISOString(),rows:[]});
 window.aoLocalReadings={router:result,muse:result,copilot:result,release:vi.fn(),website:async id=>id==="muse"?{state:"ok",rows:[{label:"Power plan",used:12,detail:"436M tokens left · Resets Jan 4"},{label:"Additional tokens",used:31,detail:"691M tokens left · Never expires"}]}:{state:id==="gemini"?"historical":"setup"}};
 mocks.report.mockReturnValue({data:{rows:[],sessions:[]}});
 mount();
 expect(await screen.findByText("88% left")).toBeVisible();
 expect(screen.getByText("69% left")).toBeVisible();
 expect(screen.getByText(/436M tokens left/)).toBeVisible();
 expect(await screen.findByText(/historical peaks/)).toBeVisible();
 expect(screen.getAllByRole("progressbar")).toHaveLength(2);
 expect(await screen.findByRole("button",{name:"Retry Cursor"})).toBeVisible();
 delete window.aoLocalReadings;
});

it("polls automatically and pauses expired sessions",()=>{
 expect(webInterval("unavailable")).toBe(180000);
 expect(webInterval("ok")).toBe(180000);
 expect(webInterval("redirect")).toBe(false);
 expect(webInterval("historical")).toBe(false);
 expect(webInterval("expired")).toBe(false);
 expect(webInterval("setup")).toBe(false);
});
