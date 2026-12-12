import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { type BuiltTx, MeshWallet, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint } from "./contract.js";
import { caudalParamsFor, type CaudalDeployment } from "./deployment.js";
import { resolveNetwork, waitForTx, waitUntil } from "./node.js";
import { chainTime, launchSettings, ProtocolSettings } from "./settings.js";
import { accrued, CaudalContract } from "./stream.js";

// End-to-end test against a real local devnet (Yaci DevKit). It runs ONLY when
// a devnet is available (INDEXER_URL, written by `just -f devnet/Justfile dev`
// or exported by the devnet's ephemeral `just test`) and the on-chain blueprint
// has been built. Otherwise it skips, so `just test` stays green without one.
//
// Flow: launch Settings → employer creates a 100 ADA stream to a worker →
// a stranger cannot claim → worker claims what has accrued → a short stream is
// claimed in full after it ends (closes, deposit back) → pause: creating fails,
// but the worker can still claim and the employer can still cancel → the
// worker is paid everything accrued and the stream NFT is burned.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";

if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("Caudal on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error("Devnet is live but no bundled blueprint — build on-chain first.");
    });
  });
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

// What each transaction of the journey costs on the devnet (same protocol
// parameters as preprod), printed at the end as a table for the README.
const costs: { op: string; fee: bigint; mem: bigint; steps: bigint; bytes: number }[] = [];

async function signAndSubmit(built: BuiltTx, op?: string): Promise<string> {
  if (op) {
    costs.push({
      op,
      fee: built.fee,
      mem: built.exUnits.mem,
      steps: built.exUnits.steps,
      bytes: built.tx.length / 2,
    });
  }
  await built.sign();
  await built.submit();
  return built.txHash;
}

async function poll<T>(fn: () => Promise<T>, ok: (v: T) => boolean, tries = 60): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(1000);
  }
  throw new Error("timed out waiting for the devnet to reach the expected state");
}

async function lovelaceOf(provider: YaciProvider, address: string): Promise<bigint> {
  const utxos = await provider.fetchAddressUTxOs(address);
  return utxos.reduce(
    (sum, u) =>
      sum + BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0"),
    0n,
  );
}

(canRun ? describe : describe.skip)("Caudal on a Yaci devnet", () => {
  it("streams, claims, closes on the final claim, pauses (claims still work), and cancels", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);

    // The devnet faucet spends its own UTxOs and answers "Topup failed" while
    // its previous top-up is still pending (seen on slower CI runners). Wait
    // for each top-up to land, and retry a refused one with backoff.
    const topup = async (address: string, ada: string, expectUtxos: number) => {
      for (let attempt = 1; ; attempt++) {
        try {
          await provider.addressTopup(address, ada);
          break;
        } catch (err) {
          if (attempt >= 6) throw err;
          await new Promise((r) => setTimeout(r, 3_000 * attempt));
        }
      }
      await poll(() => provider.fetchAddressUTxOs(address), (u) => u.length >= expectUtxos);
    };

    // Three throwaway wallets, funded from the faucet (amounts in ADA).
    const newWallet = async (fund: boolean) => {
      const brewed = MeshWallet.brew();
      const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
      const wallet = new MeshWallet({
        networkId: 0,
        fetcher: provider,
        submitter: provider,
        key: { type: "mnemonic", words },
      });
      await wallet.init();
      const address = await wallet.getChangeAddress();
      if (fund) {
        await topup(address, "10", 1); // collateral-sized
        await topup(address, "10000", 2);
      }
      return { wallet, address, words };
    };
    const employer = await newWallet(true);
    const worker = await newWallet(true);
    const stranger = await newWallet(true);

    const network = await resolveNetwork(
      {
        network: "preprod",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: employer.words,
      },
      provider,
    );

    // Governance: the employer's key runs Settings here (30 bps fee).
    const launch = await launchSettings({
      provider,
      wallet: employer.wallet,
      network,
      applyDelay: 0,
      config: { paused: false, feeBps: 30 },
    });
    await waitForTx(provider, await signAndSubmit(launch.built, "Settings: launch"));
    const settings = new ProtocolSettings({
      provider,
      wallet: employer.wallet,
      network,
      deployment: launch.deployment,
    });
    expect(await settings.read()).toEqual({ paused: false, feeBps: 30, pending: null });

    const deployment: CaudalDeployment = {
      network: "devnet",
      settings: launch.deployment,
      treasury: stranger.address, // any address: we check it receives the fee
      maxFeeBps: 100,
      minDeposit: "3000000",
    };
    const params = caudalParamsFor(deployment, 0);
    const as = (wallet: MeshWallet) => new CaudalContract({ provider, network, wallet, params });
    const employerCaudal = as(employer.wallet);
    const workerCaudal = as(worker.wallet);
    const strangerCaudal = as(stranger.wallet);

    // --- Create: 100 ADA over 20 minutes (still flowing after the pause), starting now.
    const treasuryBefore = await lovelaceOf(provider, stranger.address);
    const now = await chainTime(provider);
    const total = 100_000_000n;
    const { built: create, id } = await employerCaudal.createStream({
      recipient: worker.address,
      total,
      start: now,
      end: now + 1_200_000,
    });
    await waitForTx(provider, await signAndSubmit(create, "Create (100 ADA stream)"));
    const [stream] = await poll(
      () => employerCaudal.listStreams(),
      (s) => s.some((x) => x.id === id),
    ).then((s) => s.filter((x) => x.id === id));
    expect(stream!.datum.withdrawn).toBe(0n);
    // 30 bps of 100 ADA = 0.3 ADA, below min-ADA: the treasury gets >= 1 ADA.
    expect((await lovelaceOf(provider, stranger.address)) - treasuryBefore).toBeGreaterThanOrEqual(
      300_000n,
    );

    // --- A stranger cannot claim the worker's stream: the transaction must be
    // signed by the recipient's key, which the stranger does not hold, so the
    // node rejects it. (A tx without that required signer fails the script;
    // see the on-chain tests.)
    await wait(5_000);
    await expect(
      strangerCaudal.claim(stream!).then(({ built }) => signAndSubmit(built)),
    ).rejects.toThrow();

    // --- The worker claims what has accrued.
    const at = await chainTime(provider);
    const { built: claim, amount } = await workerCaudal.claim(stream!, at);
    expect(amount).toBe(accrued(total, stream!.datum.start, stream!.datum.end, at));
    await waitForTx(provider, await signAndSubmit(claim, "Claim (partial)"));
    const afterClaim = await poll(
      () => workerCaudal.getStream(id),
      (s) => s !== undefined && s.datum.withdrawn === amount,
    );
    expect(afterClaim!.datum.withdrawn).toBe(amount);

    // --- A short stream claimed after it ends: the final claim closes it in
    // one tx (NFT burned) and the employer gets the deposit back.
    const shortStart = await chainTime(provider);
    const { built: createShort, id: shortId } = await employerCaudal.createStream({
      recipient: worker.address,
      total: 5_000_000n,
      start: shortStart,
      end: shortStart + 15_000,
    });
    await waitForTx(provider, await signAndSubmit(createShort, "Create (short stream)"));
    const short = await poll(
      () => workerCaudal.getStream(shortId),
      (s) => s !== undefined,
    );
    await waitUntil(provider, short!.datum.end + 1_000);
    const employerBeforeFinal = await lovelaceOf(provider, employer.address);
    const { built: finalClaim, amount: finalAmount } = await workerCaudal.claim(short!);
    expect(finalAmount).toBe(5_000_000n);
    await waitForTx(provider, await signAndSubmit(finalClaim, "Final claim (closes, burns NFT)"));
    await poll(
      () => workerCaudal.listStreams(),
      (s) => !s.some((x) => x.id === shortId),
    );
    expect((await lovelaceOf(provider, employer.address)) - employerBeforeFinal).toBe(
      short!.datum.deposit,
    );

    // --- Pause: new streams are refused, but the worker can still claim what
    // accrued (claims never read Settings) and the employer can still cancel.
    const proposal = await settings.proposePaused(true);
    await waitForTx(provider, await signAndSubmit(proposal.built, "Pause: propose"));
    await waitUntil(provider, proposal.applyAfter);
    await waitForTx(provider, await signAndSubmit(await settings.apply(), "Pause: apply"));
    expect((await settings.read()).paused).toBe(true);
    await wait(3_000);
    const pausedNow = await chainTime(provider);
    await expect(
      employerCaudal.createStream({ recipient: worker.address, total: 5_000_000n, start: pausedNow, end: pausedNow + 60_000 }),
    ).rejects.toThrow();

    const { built: pausedClaim, amount: pausedAmount } = await workerCaudal.claim(afterClaim!);
    expect(pausedAmount).toBeGreaterThan(0n);
    await waitForTx(provider, await signAndSubmit(pausedClaim, "Claim while paused"));
    const afterPausedClaim = await poll(
      () => workerCaudal.getStream(id),
      (s) => s !== undefined && s.datum.withdrawn > afterClaim!.datum.withdrawn,
    );

    const workerBefore = await lovelaceOf(provider, worker.address);
    const { built: cancel, toRecipient } = await employerCaudal.cancel(afterPausedClaim!);
    expect(toRecipient).toBeGreaterThan(0n);
    await waitForTx(provider, await signAndSubmit(cancel, "Cancel (closes, burns NFT)"));
    await poll(
      () => employerCaudal.listStreams(),
      (s) => !s.some((x) => x.id === id),
    );
    // The worker received at least what was owed.
    expect((await lovelaceOf(provider, worker.address)) - workerBefore).toBeGreaterThanOrEqual(
      toRecipient,
    );

    const ada = (l: bigint) => (Number(l) / 1e6).toFixed(6);
    console.log(
      [
        "| Operation | Fee (ADA) | Memory | CPU steps | Size (bytes) |",
        "|---|---:|---:|---:|---:|",
        ...costs.map(
          (c) => `| ${c.op} | ${ada(c.fee)} | ${c.mem} | ${c.steps} | ${c.bytes} |`,
        ),
      ].join("\n"),
    );
  }, 900_000);
});
