import nodemailer, { Transporter } from "nodemailer";
import fs from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import Handlebars from "handlebars";
import { config } from "../config/env.js";

// Recreate __dirname for ES Modules
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// ==========================================
//  SMTP CONFIGURATION
// ==========================================
export const transporter: Transporter = nodemailer.createTransport({
  host: config.mailerHost,
  port: Number(config.mailerPort) || 465,
  secure: true,
  auth: {
    user: config.mailerUser,
    pass: config.mailerPass,
  },
  tls: {
    rejectUnauthorized: false,
  },
});

// Test connection on startup (non-blocking)
transporter.verify((error) => {
  if (error) {
    console.error("❌ [MAILER] Connection error:", error.message);
  } else {
    console.log("✅ [MAILER] Connected to Reg.ru SMTP successfully");
  }
});

// ==========================================
//  HANDLEBARS COMPILER ENGINE
// ==========================================

// In-memory cache for compiled Handlebars templates
// Maps a string (template name) to a compiled Handlebars template function
const templateCache: Record<string, Handlebars.TemplateDelegate> = {};

/**
 * Reads, compiles, and injects an HBS email view into the base layout.
 * Uses synchronous read because it only hits the disk once per template lifecycle.
 */
const compileEmail = (
  templateName: string,
  data: Record<string, any>,
): string => {
  try {
    const layoutPath = join(__dirname, "templates", "layouts", "base.hbs");
    const viewPath = join(
      __dirname,
      "templates",
      "emails",
      `${templateName}.hbs`,
    );

    // 1. Compile and cache the base layout if not present
    if (!templateCache["baseLayout"]) {
      if (!fs.existsSync(layoutPath))
        throw new Error(`Layout missing at ${layoutPath}`);
      const layoutSource = fs.readFileSync(layoutPath, "utf8");
      templateCache["baseLayout"] = Handlebars.compile(layoutSource);
    }

    // 2. Compile and cache the inner specific template if not present
    if (!templateCache[templateName]) {
      if (!fs.existsSync(viewPath))
        throw new Error(`Template missing at ${viewPath}`);
      const viewSource = fs.readFileSync(viewPath, "utf8");
      templateCache[templateName] = Handlebars.compile(viewSource);
    }

    // Add global variables to data
    const templateData = {
      ...data,
      currentYear: new Date().getFullYear(),
    };

    // 3. Generate the inner HTML
    const innerHtml = templateCache[templateName](templateData);

    // 4. Inject the inner HTML into the layout's {{{body}}} tag
    const finalHtml = templateCache["baseLayout"]({
      ...templateData,
      body: innerHtml,
    });

    return finalHtml;
  } catch (error) {
    console.error(
      `❌ [MAILER] Error compiling template '${templateName}':`,
      error,
    );
    throw error;
  }
};

/**
 * Sends an OTP verification code via Email.
 */
export const sendOTPtoEmail = async (toEmail: string, otpCode: string) => {
  try {
    const htmlEmail = compileEmail("otp-verification", {
      title: "Код подтверждения",
      code: otpCode,
      year: new Date().getFullYear(),
    });

    const mailOptions = {
      from: `"Klinciti" <${config.mailerUser}>`,
      to: toEmail,
      subject: "Shop | Ваш код для входа",
      html: htmlEmail,
    };

    const info = await transporter.sendMail(mailOptions);
    console.log(`OTP email sent to ${toEmail}. Message ID: ${info.messageId}`);
    return true;
  } catch (error: any) {
    console.error("Error in sendOTPEmail:", error);
    throw new Error(`Failed to send OTP email: ${error.message}`);
  }
};
