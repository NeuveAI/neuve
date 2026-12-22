import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A separate owner home keeps the saved server, its key and the routing policy out of the developer's settings.
test("identical listings share one request, keep saved keys to their named server and refuse a create-only name clash", async () => {
	const root = await mkdtemp(join(tmpdir(),"ace-discover-"));
	try {
		const child = Bun.spawn([process.execPath,"--no-env-file",join(import.meta.dir,"fixtures/routing-discover.ts")],{
			env:{PATH:process.env.PATH,HOME:root,TMPDIR:root,BUN_TMPDIR:root,ACE_HOME:join(root,"host"),
				BUN_RUNTIME_TRANSPILER_CACHE_PATH:process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH},
			stdin:"ignore",stdout:"pipe",stderr:"pipe",
		});
		const timer = setTimeout(()=>child.kill(9),15_000);
		try {
			const [code,out,error]=await Promise.all([child.exited,new Response(child.stdout).text(),new Response(child.stderr).text()]);
			expect(code, error+"\n"+out).toBe(0);
			expect(out).toContain("discovery passed");
		} finally { clearTimeout(timer); }
	} finally { await rm(root,{force:true,recursive:true}); }
},20_000);
