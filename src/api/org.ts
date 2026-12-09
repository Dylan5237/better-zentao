import { z } from "zod";
import { requiredFieldsDto } from "../core/dto/metadata.ts";
import type { RequiredFieldsMap } from "../core/dto/metadata.ts";
import {
  currentUserDto,
  departmentNodeDto,
  instanceConfigDto,
  instanceWebRouteDto,
  userDto,
} from "../core/dto/org.ts";
import type {
  CurrentUser,
  DepartmentNode,
  InstanceConfig,
  User,
} from "../core/dto/org.ts";
import type { ZentaoReadClient } from "./client.ts";
import { paginate } from "./internal/paginate.ts";
import { getReadClient } from "./internal/read-client.ts";
import { pageSchema } from "./internal/read-page.ts";
import type { TaskReadBoundary } from "./task.ts";

const userPage = pageSchema("users", userDto, true);
const instanceRequest = {
  pathTemplate: "/index.php",
  query: { mode: "getconfig" },
} as const;

export async function getInstanceConfig(
  client: ZentaoReadClient,
  boundary?: TaskReadBoundary,
): Promise<InstanceConfig> {
  return getReadClient(client).http.read(
    {
      ...instanceRequest,
      ...boundary,
      schemaFields: Object.keys(instanceConfigDto.in.shape),
    },
    instanceConfigDto,
  );
}

export function getInstanceWebRoute(client: ZentaoReadClient) {
  return getReadClient(client).http.read(
    {
      ...instanceRequest,
      schemaFields: Object.keys(instanceWebRouteDto.in.shape),
    },
    instanceWebRouteDto,
  );
}

export async function getCurrentUser(
  client: ZentaoReadClient,
): Promise<CurrentUser> {
  return getReadClient(client).http.read(
    {
      pathTemplate: "/api.php/v1/user",
      schemaFields: Object.keys(currentUserDto.in.shape),
    },
    currentUserDto,
  );
}

export async function getRequiredFields(
  client: ZentaoReadClient,
): Promise<RequiredFieldsMap> {
  return getReadClient(client).http.read(
    {
      pathTemplate: "/api.php/v1/requiredFields",
      schemaFields: Object.keys(requiredFieldsDto.in.shape),
    },
    requiredFieldsDto,
  );
}

export async function getDepartments(
  client: ZentaoReadClient,
  boundary: UserDirectoryReadBoundary = {},
): Promise<DepartmentNode[]> {
  return getReadClient(client).http.read(
    {
      pathTemplate: "/api.php/v1/departments",
      schemaFields: ["id", "name", "parent", "items"],
      ...boundary,
    },
    z.array(departmentNodeDto),
  );
}

export interface UserDirectoryReadBoundary {
  readonly signal?: AbortSignal;
  readonly isAuthorized?: () => boolean;
  readonly roundDeadline?: number;
}

export async function listUsers(
  client: ZentaoReadClient,
  boundary: UserDirectoryReadBoundary = {},
): Promise<{ items: User[]; truncated: boolean }> {
  return paginate(
    getReadClient(client).http,
    {
      pathTemplate: "/api.php/v2/users",
      schemaFields: ["users", "total", "pager"],
      ...boundary,
    },
    {
      mode: "v2",
      pageSize: 3000,
      schema: userPage,
    },
  );
}

export async function listUsersByDepartment(
  client: ZentaoReadClient,
  departmentId: number,
): Promise<{ items: User[]; truncated: boolean }> {
  return paginate(
    getReadClient(client).http,
    {
      pathTemplate: "/api.php/v2/company/browse",
      objectId: departmentId,
      query: { param: departmentId, type: "bydept" },
      schemaFields: ["users", "total", "pager"],
    },
    {
      mode: "v2",
      pageSize: 200,
      schema: userPage,
    },
  );
}
