import {endpoint,json} from '@/lib/http';
import {HttpError} from '@/lib/errors';
import {deployedBuild} from '@/lib/build-info';
import {localExecution,localWorkerEnvironment} from '@/lib/jobs';
import childProcess from 'node:child_process';
export const runtime='nodejs';
export const maxDuration=10;

// HOME can mask a lost macOS user lookup in homedir(). Check both in a fresh worker
// environment. Only the exit status leaves the probe, never identity or error details.
function workerUserOk():Promise<boolean>{
  return new Promise<boolean>(resolve=>{
    childProcess.execFile(process.execPath,['-e',`
      const os = require('node:os');
      if (!os.homedir() || !os.userInfo().username) process.exitCode = 1;
    `],{env:localWorkerEnvironment(),timeout:3000,killSignal:'SIGKILL'},error=>resolve(!error));
  }).catch(()=>false);
}
/**
 * Read-only and capability-free: the build this deployment runs (package version, commit, dirty),
 * from the dist/build-info.json written during its build. `verify-hosted --wait-for <sha>` polls it
 * to learn when a push is live. Never cached.
 */
export async function GET(request:Request){return endpoint(request,async()=>{
  let build;
  try{build=await deployedBuild();}catch{throw new HttpError(503,'Build information is unavailable in this deployment.');}
  return json({schemaVersion:1,...build,...(localExecution()?{workerUserOk:await workerUserOk()}:{})});
});}
