import { z } from "zod";

export interface WecomDirectoryDepartment {
  readonly id: number;
  readonly name: string;
  readonly parentId: number | null;
}

export interface WecomDirectoryMember {
  readonly userId: string;
  readonly realname: string;
  readonly departmentIds: readonly number[];
  readonly mainDepartmentId: number | null;
  readonly status?: number;
  readonly enabled: boolean;
  readonly departmentName?: string;
}

export type WecomDirectoryGap =
  | { readonly source: "tags"; readonly reasonCode: "tag_scope_not_expanded" }
  | {
      readonly source: "user_list";
      readonly reasonCode: "simplelist_fallback";
    };

export type WecomDirectorySyncResult =
  | {
      readonly ok: true;
      readonly departments: readonly WecomDirectoryDepartment[];
      readonly candidates: readonly WecomDirectoryMember[];
      readonly completeness: "complete" | "partial";
      readonly gaps: readonly WecomDirectoryGap[];
    }
  | {
      readonly ok: false;
      readonly reasonCode: string;
      readonly retryable: boolean;
    };

const departmentId = z.int().positive();
const optionalParentId = z.int().nonnegative().nullish();

// 上游会附带通讯资料和部门负责人；只校验并投影白名单字段。
export const wecomDirectoryDepartmentsSchema = z.object({
  errcode: z.literal(0),
  department: z.array(
    z
      .object({
        id: departmentId,
        name: z.string(),
        parentid: optionalParentId,
      })
      .transform(({ id, name, parentid }): WecomDirectoryDepartment => ({
        id,
        name,
        parentId: parentid || null,
      })),
  ),
});

export const wecomDirectoryMemberSchema = z
  .object({
    userid: z.string(),
    name: z.string(),
    department: z.array(departmentId).optional(),
    main_department: optionalParentId,
    status: z.int().optional(),
    enable: z.int().optional(),
  })
  .transform(
    ({
      userid,
      name,
      department,
      main_department,
      status,
      enable,
    }): WecomDirectoryMember => ({
      userId: userid,
      realname: name,
      departmentIds: [...new Set(department)],
      mainDepartmentId: main_department || null,
      ...(status === undefined ? {} : { status }),
      enabled: enable !== 0 && (status === undefined || status === 1),
    }),
  );

export const wecomDirectoryMembersSchema = z.object({
  errcode: z.literal(0),
  userlist: z.array(wecomDirectoryMemberSchema),
});
