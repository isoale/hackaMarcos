# Caudal: `just build`, `just test`, `just clean`. Each component (on-chain,
# off-chain, devnet, frontend) has its own Justfile for the rest.

default:
    @just --list

# --- On-chain (Aiken) ---
build-on-chain:
    @echo '{{BOLD + CYAN}}▶ on-chain · building · Aiken{{NORMAL}}'
    @just -f on-chain/Justfile build

test-on-chain:
    @echo '{{BOLD + CYAN}}▶ on-chain · testing · Aiken{{NORMAL}}'
    @just -f on-chain/Justfile test

# --- Off-chain (MeshJS) ---
build-off-chain:
    @echo '{{BOLD + CYAN}}▶ off-chain · building · MeshJS{{NORMAL}}'
    @just -f off-chain/Justfile build

test-off-chain:
    @echo '{{BOLD + CYAN}}▶ off-chain · testing · MeshJS{{NORMAL}}'
    @just -f off-chain/Justfile test

# --- Devnet (Yaci DevKit) ---
# Required by default, so a green `just test` means the e2e really ran.
# CARDANO_INIT_REQUIRE_DEVNET= (empty) allows skipping it without Yaci.
test-integration:
    @echo '{{BOLD + CYAN}}▶ devnet · integration test · Yaci DevKit{{NORMAL}}'
    @CARDANO_INIT_REQUIRE_DEVNET="${CARDANO_INIT_REQUIRE_DEVNET-1}" just -f devnet/Justfile test

# --- Frontend (Vite + React) ---
build-frontend:
    @echo '{{BOLD + CYAN}}▶ frontend · building · Vite{{NORMAL}}'
    @just -f frontend/Justfile build

# Local web app on http://localhost:5173 (start `just devnet` first, in
# another terminal, and run `just -f off-chain/Justfile settings-init` once).
frontend:
    @just -f frontend/Justfile dev

# Persistent local devnet (Yaci DevKit). Long-running: Ctrl-C to stop.
devnet:
    @just -f devnet/Justfile dev

# --- Aggregate tasks ---
build: build-on-chain build-off-chain build-frontend
    @echo '{{BOLD + GREEN}}✓ Build complete{{NORMAL}}'

# Build the blueprint first (consumers read ../blueprint/plutus.json), then run
# each component's tests in role order. A fullstack `protocol` component is the
# blueprint producer, so it builds and tests first.
test: build-on-chain test-on-chain test-off-chain test-integration
    @echo '{{BOLD + BLACK + BG_GREEN}}  ✓  All tests passed  {{NORMAL}}'

clean:
    just -f on-chain/Justfile clean
    just -f off-chain/Justfile clean
    just -f devnet/Justfile clean
    just -f frontend/Justfile clean
    rm -f blueprint/plutus.json
    @echo '{{BOLD + GREEN}}✓ Clean complete{{NORMAL}}'
