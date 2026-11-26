import dotenv from "dotenv";
import path from "path";

const rootEnvPath = path.resolve(process.cwd(), ".env");

// console.log(rootEnvPath);

dotenv.config({ path: rootEnvPath });

export const config = {
  nodeEnv: process.env.NODE_ENV || "development",
  port: Number(process.env.PORT) || 8800,
  host: process.env.HOST || "0.0.0.0",
  dbName: process.env.POSTGRES_DB,
  dbDirectUrl: process.env.DB_DIRECT_URL,
  mailerHost: process.env.EMAIL_HOST,
  mailerPort: process.env.EMAIL_PORT,
  mailerUser: process.env.EMAIL_USER,
  mailerPass: process.env.EMAIL_PASS,
  mailerFromName: process.env.EMAIL_FROM_NAME,
  apiBaseUrl: process.env.API_BASE_URL,
  webAppUrl: process.env.WEB_APP_URL,
  tinkoffApiUrl:
    process.env.TINKOFF_API_URL || "https://securepay.tinkoff.ru/v2",
  tinkoffMainShopCode: process.env.TINKOFF_MAIN_SHOP_CODE,
  tinkoffCommissionShopCode: process.env.TINKOFF_COMMISSION_SHOP_CODE,
  tinkoffTerminalKey: process.env.TINKOFF_TERMINAL_KEY,
  tinkoffPassword: process.env.TINKOFF_PASSWORD,
};
