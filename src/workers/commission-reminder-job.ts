import { cashSettingsService } from "../services/cash-settings.service.js";
import { pruneStaleFcmTokens } from "../services/notification.js";

const INTERVAL_MS = 60 * 60 * 1000; // Hourly overdue enforcement; cooldowns & dedupe keys prevent repeat pushes
const TOKEN_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000; // Daily 60-day stale FCM token hygiene

export class CommissionReminderSweeper {
  private timer: NodeJS.Timeout | null = null;
  private isRunning = false;
  private lastTokenPruneAt = 0;

  start(): void {
    if (this.timer) return;
    void this.runOnce();
    this.timer = setInterval(() => void this.runOnce(), INTERVAL_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async runOnce(): Promise<void> {
    if (this.isRunning) return;
    this.isRunning = true;

    try {
      const report = await cashSettingsService.runOverdueDebtEnforcement({
        dryRun: false,
      });

      if (
        !report.skippedDueToLock &&
        (report.warned.length > 0 ||
          report.cashBlocked.length > 0 ||
          report.accountSuspended.length > 0)
      ) {
        console.log("🕒 CommissionReminderSweeper run complete:", {
          evaluated: report.evaluatedCount,
          warned: report.warned.length,
          cashBlocked: report.cashBlocked.length,
          accountSuspended: report.accountSuspended.length,
        });
      }
    } catch (err: unknown) {
      console.error("❌ CommissionReminderSweeper failed:", err);
    }

    // Daily stale FCM token cleanup (independent of overdue enforcement)
    if (Date.now() - this.lastTokenPruneAt >= TOKEN_PRUNE_INTERVAL_MS) {
      try {
        const deletedCount = await pruneStaleFcmTokens(60);
        this.lastTokenPruneAt = Date.now();
        if (deletedCount > 0) {
          console.log(`🧹 Pruned ${deletedCount} stale FCM token(s) (>60d)`);
        }
      } catch (pruneErr: unknown) {
        console.warn("⚠️ Stale FCM token prune skipped:", pruneErr);
      }
    }

    this.isRunning = false;
  }
}

export const commissionReminderSweeper = new CommissionReminderSweeper();
