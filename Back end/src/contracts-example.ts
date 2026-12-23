import { loginRequestSchema } from "@servicedesk/shared";

export function parseLoginContract(input: unknown) {
  return loginRequestSchema.parse(input);
}
