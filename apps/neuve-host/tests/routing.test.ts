import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A separate owner home keeps credentials and the running gateway out of the developer's workspace.
test("owner gateway discovers, qualifies, previews, dispatches and revokes a prefixed endpoint without leaking keys or duplicating probes", async () => {
	const root = await mkdtemp(join(tmpdir(),"ace-routing-"));
	try {
		const child = Bun.spawn([process.execPath,"--no-env-file",join(import.meta.dir,"fixtures/routing.ts")],{
			env:{PATH:process.env.PATH,HOME:root,TMPDIR:root,BUN_TMPDIR:root,ACE_HOME:join(root,"host"),
				OPENAI_PROJECT_ID:"ambient",GH_CONFIG_DIR:join(root,"gh"),
				BUN_RUNTIME_TRANSPILER_CACHE_PATH:process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH},
			stdin:"ignore",stdout:"pipe",stderr:"pipe",
		});
		const timer = setTimeout(()=>child.kill(9),25_000);
		try {
			const [code,out,error]=await Promise.all([child.exited,new Response(child.stdout).text(),new Response(child.stderr).text()]);
			expect(code, error+"\n"+out).toBe(0);
			expect(out).toContain("hosted routing passed");
			expect(out).toContain("routing passed");
		} finally { clearTimeout(timer); }
	} finally { await rm(root,{force:true,recursive:true}); }
},30_000);
