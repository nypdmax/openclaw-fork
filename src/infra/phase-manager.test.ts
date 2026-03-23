import { describe, expect, it, beforeEach } from "vitest";
import { PhaseManager, resetPhaseManagerForTest, getPhaseManager } from "./phase-manager.js";

describe("PhaseManager", () => {
  let pm: PhaseManager;
  const sk = "agent:main:main";

  beforeEach(() => {
    pm = new PhaseManager();
    resetPhaseManagerForTest();
  });

  // -----------------------------------------------------------------------
  // Initial state
  // -----------------------------------------------------------------------

  it("starts in RECON phase", () => {
    expect(pm.getCurrentPhase(sk)).toBe("RECON");
  });

  // -----------------------------------------------------------------------
  // RECON_BINS
  // -----------------------------------------------------------------------

  describe("RECON phase — allowed commands", () => {
    const reconCommands = [
      "ls -la",
      "cat package.json",
      "grep -r 'foo' src/",
      "head -20 file.txt",
      "tail -f log.txt",
      "wc -l src/index.ts",
      "find . -name '*.ts'",
      "git log --oneline -10",
      "git diff HEAD~1",
      "git status",
      "git show HEAD",
      "git branch -a",
      "which node",
      "echo hello",
      "pwd",
      "env",
    ];

    for (const cmd of reconCommands) {
      it(`allows "${cmd}"`, () => {
        const result = pm.evaluateCommand(sk, cmd);
        expect(result.allowed).toBe(true);
        expect(result.phase).toBe("RECON");
      });
    }
  });

  describe("RECON phase — blocked commands", () => {
    const blockedCommands = [
      "rm -rf /tmp/foo",
      "mv file1 file2",
      "cp file1 file2",
      "chmod 755 script.sh",
      "curl https://example.com",
      "wget https://example.com",
      "sudo apt install something",
      "node script.js",
      "python script.py",
    ];

    for (const cmd of blockedCommands) {
      it(`blocks "${cmd}"`, () => {
        const result = pm.evaluateCommand(sk, cmd);
        expect(result.allowed).toBe(false);
        expect(result.phase).toBe("RECON");
        expect((result as { reason: string }).reason).toContain("exec denied");
      });
    }
  });

  // -----------------------------------------------------------------------
  // COMPUTE_BINS
  // -----------------------------------------------------------------------

  describe("COMPUTE phase — allowed commands", () => {
    const computeCommands = [
      "jq '.name' package.json",
      "sort file.txt",
      "uniq -c sorted.txt",
      "awk '{print $1}' data.csv",
      'sed "s/old/new/" file.txt',
      "diff file1.txt file2.txt",
      "node --check index.js",
      "node -c index.js",
      "node -e 'console.log(1+1)'",
      "node -p 'Math.PI'",
      "python -m py_compile script.py",
      "python -c 'print(1+1)'",
      "python3 -c 'import sys; print(sys.version)'",
      "ruby -c script.rb",
      "deno check mod.ts",
      "tsc --noEmit",
      "eslint src/",
      "prettier --check .",
      "npm list",
      "npm view react version",
      "pip list",
    ];

    for (const cmd of computeCommands) {
      it(`allows "${cmd}"`, () => {
        const result = pm.evaluateCommand(sk, cmd);
        expect(result.allowed).toBe(true);
      });
    }
  });

  describe("COMPUTE phase — auto-upgrade from RECON", () => {
    it("upgrades to COMPUTE when a COMPUTE_BINS command is executed in RECON", () => {
      expect(pm.getCurrentPhase(sk)).toBe("RECON");
      const result = pm.evaluateCommand(sk, "jq '.name' package.json");
      expect(result.allowed).toBe(true);
      expect(pm.getCurrentPhase(sk)).toBe("COMPUTE");
    });

    it("stays in COMPUTE after upgrade", () => {
      pm.evaluateCommand(sk, "jq '.name' package.json");
      expect(pm.getCurrentPhase(sk)).toBe("COMPUTE");
      // RECON commands still work in COMPUTE
      const result = pm.evaluateCommand(sk, "ls -la");
      expect(result.allowed).toBe(true);
    });
  });

  // -----------------------------------------------------------------------
  // sed -i detection
  // -----------------------------------------------------------------------

  describe("sed in-place detection", () => {
    const mutationVariants = [
      "sed -i 's/old/new/' file.txt",
      "sed -i'' 's/old/new/' file.txt",
      "sed -i.bak 's/old/new/' file.txt",
      "sed -ni 'p' file.txt",
      "sed -nEi 's/old/new/' file.txt",
      "sed --in-place 's/old/new/' file.txt",
      "sed --in-place=.bak 's/old/new/' file.txt",
    ];

    for (const cmd of mutationVariants) {
      it(`blocks "${cmd}"`, () => {
        const result = pm.evaluateCommand(sk, cmd);
        expect(result.allowed).toBe(false);
        expect((result as { reason: string }).reason).toContain("sed -i");
      });
    }

    it('allows sed without -i: sed "s/old/new/" file.txt', () => {
      const result = pm.evaluateCommand(sk, 'sed "s/old/new/" file.txt');
      expect(result.allowed).toBe(true);
    });

    it("allows piped sed: cat file | sed 's/old/new/'", () => {
      // extractBin takes the first token, which is "cat"
      const result = pm.evaluateCommand(sk, "cat file | sed 's/old/new/'");
      expect(result.allowed).toBe(true);
    });
  });

  // -----------------------------------------------------------------------
  // MUTATE_PENDING
  // -----------------------------------------------------------------------

  describe("MUTATE_PENDING phase", () => {
    it("blocks all commands in MUTATE_PENDING", () => {
      pm.transitionToMutatePending(sk);
      const result = pm.evaluateCommand(sk, "ls -la");
      expect(result.allowed).toBe(false);
      expect((result as { reason: string }).reason).toContain("plan approval pending");
    });
  });

  // -----------------------------------------------------------------------
  // MUTATE
  // -----------------------------------------------------------------------

  describe("MUTATE phase", () => {
    it("delegates to planEnforcement in MUTATE phase", () => {
      pm.transitionToMutatePending(sk);
      pm.transitionToMutate(sk);
      const result = pm.evaluateCommand(sk, "rm -rf /tmp/foo");
      expect(result.allowed).toBe(true);
      expect(result.phase).toBe("MUTATE");
      if (result.allowed) {
        expect(result.delegateToPlanEnforcement).toBe(true);
      }
    });
  });

  // -----------------------------------------------------------------------
  // Phase transitions
  // -----------------------------------------------------------------------

  describe("phase transitions", () => {
    it("transitionToMutatePending sets MUTATE_PENDING", () => {
      pm.transitionToMutatePending(sk);
      expect(pm.getCurrentPhase(sk)).toBe("MUTATE_PENDING");
    });

    it("transitionToMutate sets MUTATE", () => {
      pm.transitionToMutatePending(sk);
      pm.transitionToMutate(sk);
      expect(pm.getCurrentPhase(sk)).toBe("MUTATE");
    });

    it("resetToRecon resets to RECON from MUTATE", () => {
      pm.transitionToMutatePending(sk);
      pm.transitionToMutate(sk);
      pm.resetToRecon(sk);
      expect(pm.getCurrentPhase(sk)).toBe("RECON");
    });

    it("resetToRecon is a no-op if already RECON", () => {
      pm.resetToRecon(sk);
      expect(pm.getCurrentPhase(sk)).toBe("RECON");
    });

    it("resetToRecon resets from COMPUTE", () => {
      pm.evaluateCommand(sk, "jq '.' file.json");
      expect(pm.getCurrentPhase(sk)).toBe("COMPUTE");
      pm.resetToRecon(sk);
      expect(pm.getCurrentPhase(sk)).toBe("RECON");
    });

    it("transitionToMutate from RECON still transitions (logs unexpected warning)", () => {
      expect(pm.getCurrentPhase(sk)).toBe("RECON");
      pm.transitionToMutate(sk);
      expect(pm.getCurrentPhase(sk)).toBe("MUTATE");
    });

    it("transitionToMutate from COMPUTE logs unexpected warning", () => {
      pm.evaluateCommand(sk, "jq '.' file.json");
      expect(pm.getCurrentPhase(sk)).toBe("COMPUTE");
      pm.transitionToMutate(sk);
      expect(pm.getCurrentPhase(sk)).toBe("MUTATE");
    });
  });

  // -----------------------------------------------------------------------
  // Session isolation
  // -----------------------------------------------------------------------

  describe("session isolation", () => {
    const sk2 = "agent:main:secondary";

    it("sessions have independent phases", () => {
      pm.transitionToMutatePending(sk);
      expect(pm.getCurrentPhase(sk)).toBe("MUTATE_PENDING");
      expect(pm.getCurrentPhase(sk2)).toBe("RECON");
    });

    it("resetToRecon only affects target session", () => {
      pm.transitionToMutatePending(sk);
      pm.transitionToMutate(sk);
      pm.evaluateCommand(sk2, "jq '.' file.json");
      expect(pm.getCurrentPhase(sk2)).toBe("COMPUTE");

      pm.resetToRecon(sk);
      expect(pm.getCurrentPhase(sk)).toBe("RECON");
      expect(pm.getCurrentPhase(sk2)).toBe("COMPUTE");
    });
  });

  // -----------------------------------------------------------------------
  // Global singleton
  // -----------------------------------------------------------------------

  describe("global singleton", () => {
    it("getPhaseManager returns the same instance", () => {
      resetPhaseManagerForTest();
      const a = getPhaseManager();
      const b = getPhaseManager();
      expect(a).toBe(b);
    });

    it("resetPhaseManagerForTest creates a new instance", () => {
      const a = getPhaseManager();
      resetPhaseManagerForTest();
      const b = getPhaseManager();
      expect(a).not.toBe(b);
    });
  });

  // -----------------------------------------------------------------------
  // removeSession
  // -----------------------------------------------------------------------

  describe("removeSession", () => {
    it("clears session state", () => {
      pm.transitionToMutatePending(sk);
      expect(pm.getCurrentPhase(sk)).toBe("MUTATE_PENDING");
      pm.removeSession(sk);
      // Next access recreates with RECON
      expect(pm.getCurrentPhase(sk)).toBe("RECON");
    });
  });
});
