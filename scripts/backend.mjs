import {spawn} from "node:child_process";
import {existsSync, readFileSync} from "node:fs";
for (const path of [".env.local", ".env"]) {
  if (!existsSync(path)) continue;
  const lines=readFileSync(path,"utf8").split(/\r?\n/);
  if (lines.some(l=>/^\s*(CONVEX_DEPLOY_KEY|CONVEX_SELF_HOSTED_URL|CONVEX_DEPLOYMENT)\s*=/.test(l) &&
      !/^CONVEX_DEPLOYMENT=anonymous:/.test(l))) {
    throw new Error("Use a fresh checkout without a linked deployment.");
  }
}
const env={...process.env, CONVEX_AGENT_MODE:"anonymous"};
for (const key of ["CONVEX_DEPLOY_KEY","CONVEX_SELF_HOSTED_URL","CONVEX_SELF_HOSTED_ADMIN_KEY","CONVEX_DEPLOYMENT"]) delete env[key];
const child=spawn(process.execPath,["node_modules/convex/bin/main.js","dev","--tail-logs","disable"],{env,stdio:"inherit"});
child.on("exit",code=>{process.exitCode=code??0});
