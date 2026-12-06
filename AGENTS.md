# Agent Instructions (PerfGym)

## E2E Verification — test like Parth (do not stop at "tests pass")

Goal: prove the feature works end-to-end, the way Parth would manually.

### Default local verification (this machine)
1. Install/build if needed: `pnpm install` (only if deps missing), `pnpm build`.
2. Run real checks:
   - `pnpm test`
   - `node bin/perfgym.js --help` (CLI boots)
   - `node bin/perfgym-mcp.js` MCP stdio sanity: initialize + `tools/list` (must return perfgym tools)
3. For perf-loop changes, run the actual flow, not just unit tests:
   - `npx perfgym init` in a temp fixture/project (or use `demo/`/`examples/` as appropriate)
   - `perfgym baseline` then make/observe a mutation then `perfgym step`
   - confirm invariant gate, rule/lint output, metric delta, and rollback/checkpoint behavior with real command output/artifacts.
4. Report evidence: commands run, exit codes, key output lines, artifact paths. Never claim PASS without running it.

### Device / simulator / Android perf verification (MANDATORY routing)
When verification needs an Android emulator/device, app pairing, or on-device performance measuring:
- **NEVER spawn/start an Android emulator, ADB server, or install emulator tooling on a Debian/low-RAM worker box.** This host is not capable.
- The **only Android device host is Parth's laptop `DESKTOP-IJO3ROS` (T3 environment `0f8b5665-9725-4688-948d-a35d93fddeb9`)**.
- If laptop T3 link is expired/unreachable, ask Parth to re-enable/re-link it (manual unblock). Do not fall back to local emulator.
- Once linked, run the test on the laptop via T3:
  - `t3_environment_links` to confirm laptop is linked.
  - `delegate_task` with `target.environmentId="0f8b5665-9725-4688-948d-a35d93fddeb9"` and a task that performs the device flow on that machine.
  - On the laptop session: call `device_open` with the laptop hostId/deviceId, then use the returned `agent-device` CLI for launch/relaunch, deep link, tap/text, screenshots, recording, perf capture. Use `device_screenshot` to inspect.
  - `ssh/simctl/adb` are fine on the laptop only for build/install/logs/port-forward or things agent-device cannot do (never for the interactive device control flow that device tools cover).
- End-to-end device flow to verify when relevant: boot/attach simulator on laptop -> install/launch target app/build -> pair/connect PerfGym measurement -> run the benchmark/profile -> capture metrics + screenshots/logs -> confirm pairing, performance numbers, and regression/pass-fail decision. Save artifacts and report paths.

### What "working" means
- CLI/MCP commands execute for real.
- Baseline/step loop produces a real fitness decision (checkpoint or rollback) with reason.
- Any device/perf claim is backed by a real run on the laptop device/simulator (not assumed).
