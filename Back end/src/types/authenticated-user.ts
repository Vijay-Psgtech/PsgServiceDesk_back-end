import type { UserRole } from "@servicedesk/shared";

export interface AuthenticatedUser {
  id: string;
  institutionId: string;
  fullName: string;
  email: string | null;
  role: UserRole;
  departmentId: string | null;
}
