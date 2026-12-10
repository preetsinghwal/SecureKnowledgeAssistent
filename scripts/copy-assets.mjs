// Copies non-TypeScript runtime assets (SQL) next to the compiled output.
import { cpSync, mkdirSync } from "node:fs";

mkdirSync("dist/sql", { recursive: true });
cpSync("src/sql/schema.sql", "dist/sql/schema.sql");
