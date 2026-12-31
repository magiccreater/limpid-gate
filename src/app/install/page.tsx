import Link from "next/link";
import { AuthBar } from "../auth-bar";
import { Brand, Icon } from "../icons";
import styles from "../screens.module.css";

const INSTALL_URL = "https://github.com/apps/limpid-gate/installations/new";

const LIMPID_YML_EXAMPLE = `version: 1
# GitHub Actions check names that must pass. Replaces LIMPID_TRUSTED_CHECKS for this repository.
required_ci_checks: [test, lint]
# Who writes the code: human, anthropic, amazon-nova, openai, mistral, deepseek, qwen, moonshot, meta-llama, google, xai, zai or nvidia.
# That family's reviews don't count. Without it, a gate with model reviews stays pending.
author: anthropic
model_reviews:
  min_distinct_families: 2   # 2 to 5
scans:
  risky_patterns: block      # eval, SQL or shell injection, text aimed at the AI reviewer: warn (the default) or block
  weak_crypto: block         # MD5, SHA-1 and hard-coded keys: always block when AI reviews are on
  quantum_crypto: warn       # RSA and elliptic-curve: warn (the default) or block
human_signoff: false         # set to true to require human sign-off on each revision`;

export default function InstallPage() {
  return (
    <div className={styles.shell}>
      <header className={styles.topbar}>
        <div className={styles.topbarLeft}>
          <Link href="/" className={styles.brandLink}>
            <Brand />
          </Link>
          <nav className={styles.navLinks} aria-label="Main">
            <Link href="/" className={styles.navLink}>
              Dashboard
            </Link>
            <Link href="/install" className={styles.navLink} aria-current="page">
              Install
            </Link>
          </nav>
        </div>
        <AuthBar returnTo="/install" />
      </header>

      <main className={styles.page}>
        <div>
          <h1>Install on your repo</h1>
          <p>
            Limpid Gate blocks pull requests until fresh CI checks, a deterministic scan, independent model reviews, and
            optional human sign-off all match the exact commit being merged.
          </p>
        </div>

        <p className={styles.notice}>
          <strong>Private app for now:</strong> Limpid Gate is currently a private GitHub App, so only its owner can
          install it. To test it on your own repository, register your own GitHub App using the setup steps in the
          repository README.
        </p>

        <ol className={styles.stepList}>
          <li className={styles.stepCard}>
            <div className={styles.stepTitle}>
              <span className={styles.stepNum} aria-hidden="true">
                1
              </span>
              <h2>Install the GitHub App</h2>
            </div>
            <p>
              Choose the repositories you want Limpid Gate to check. Access for human sign-off is checked live against
              GitHub on every request, so there is no separate account-linking step.
            </p>
            <div className={styles.actions}>
              <a
                className={styles.primaryBtn}
                href={INSTALL_URL}
                target="_blank"
                rel="noreferrer"
              >
                Install Limpid Gate on GitHub
                <Icon name="external" size={15} />
              </a>
            </div>
          </li>

          <li className={styles.stepCard}>
            <div className={styles.stepTitle}>
              <span className={styles.stepNum} aria-hidden="true">
                2
              </span>
              <h2>Add your own AI keys</h2>
            </div>
            <p>
              The AI reviews run on your own OpenRouter and Groq accounts, with free models only. As an admin of the
              repository, open <code>/settings/&#123;owner&#125;/&#123;repo&#125;</code> on this site, sign in with GitHub
              and save the keys it lists. Without them the AI reviews don&apos;t run and the gate stays closed.
            </p>
            <p className={styles.muted}>
              These services may keep the code they are sent, so only public repositories are reviewed.
            </p>
          </li>

          <li className={styles.stepCard}>
            <div className={styles.stepTitle}>
              <span className={styles.stepNum} aria-hidden="true">
                3
              </span>
              <h2>Add .limpid.yml to your base branch</h2>
            </div>
            <p>
              Commit <code>.limpid.yml</code> to the protected base branch (for example <code>main</code>). Every key
              except <code>version</code> is optional. The gate always reads this file from the base branch tip, never
              from a pull request, and any rule change makes earlier evidence stale.
            </p>
            <pre className={styles.codeBlock}>
              <code>{LIMPID_YML_EXAMPLE}</code>
            </pre>
          </li>

          <li className={styles.stepCard}>
            <div className={styles.stepTitle}>
              <span className={styles.stepNum} aria-hidden="true">
                4
              </span>
              <h2>Require the limpid/gate check</h2>
            </div>
            <p>
              In your repository branch protection or ruleset settings, require the <code>limpid/gate</code> status
              check from the Limpid Gate App, and require branches to be up to date before merging.
            </p>
            <p className={styles.muted}>
              When <code>human_signoff: true</code> is enabled, sign off on a pull request at{" "}
              <code>/pr/&#123;owner&#125;/&#123;repo&#125;/&#123;number&#125;</code> once all other checks pass.
            </p>
          </li>
        </ol>
      </main>
    </div>
  );
}
