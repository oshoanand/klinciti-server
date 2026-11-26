import { cashSettingsService } from "../services/cash-settings.service.js";

const INTERVAL_MS = 60 * 60 * 1000; // Run hourly; cooldown & dedupe keys prevent repeat pushes

export class CommissionReminderSweeper {
  private timer: NodeJS.Timeout | null = null;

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
    try {
      const report = await cashSettingsService.runOverdueDebtEnforcement({
        dryRun: false,
      });

      if (report.skippedDueToLock) return;

      if (
        report.warned.length > 0 ||
        report.cashBlocked.length > 0 ||
        report.accountSuspended.length > 0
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
  }
}

export const commissionReminderSweeper = new CommissionReminderSweeper();
