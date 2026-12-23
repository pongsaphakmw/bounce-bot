import * as z from "zod";

export const ServerProblemSchema = z.enum(["model", "computers", "jobs", "migrations"]);
export type ServerProblem = z.infer<typeof ServerProblemSchema>;
