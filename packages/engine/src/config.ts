import path from "node:path";
import { config } from "@saldo/core/config";

// Settings owned by the engine: the classification and review providers.
// Paths shared with core (the data directory, the database, the repository
// root) stay on core's config.
export const engineConfig = {
  classificationModelFile: process.env.SALDO_CLASSIFICATION_MODEL_FILE,
  classificationCalibrationFile: process.env.SALDO_CLASSIFICATION_CALIBRATION_FILE,
  classificationProvider: process.env.SALDO_CLASSIFICATION_PROVIDER ?? "local",
  jevConfigFile: process.env.SALDO_JEV_CONFIG_FILE ?? path.join(config.saldoHome, "jev_config"),
  // "full" (default) sends today's payload; "narrow" drops counterparty fields and masks person-name-like text for Jev (L3).
  jevPayloadScope: process.env.SALDO_JEV_PAYLOAD_SCOPE ?? "full",
  // Optional private state and municipal observances; absent means national holidays only.
  holidayCalendarFile: process.env.SALDO_HOLIDAY_CALENDAR_FILE ?? path.join(config.saldoHome, "holiday_calendar.json"),
};
