import { z } from "zod";
import { passwordSchema } from "./password";
import { usernameSchema } from "./username";
import { publicUserSchema } from "./user";

export const registerBodySchema = z.object({
  username: usernameSchema,
  password: passwordSchema,
});

export const loginBodySchema = registerBodySchema;

const recoveryCodeSchema = z.string().trim().regex(/^[A-Za-z0-9_-]{22}$/);

export const recoveryBodySchema = z.object({
  username: usernameSchema,
  recoveryCode: recoveryCodeSchema,
  password: passwordSchema,
  passwordConfirmation: z.string(),
}).refine((body) => body.password === body.passwordConfirmation, {
  path: ["passwordConfirmation"],
});

export type RecoveryBody = z.input<typeof recoveryBodySchema>;
export const rotateRecoveryBodySchema = z.object({ password: passwordSchema });
export const recoveryCodeResponseSchema = z.object({ recoveryCode: recoveryCodeSchema });
export const registrationResponseSchema = publicUserSchema.extend(recoveryCodeResponseSchema.shape);
