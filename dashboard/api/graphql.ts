import { handleGraphqlProxy } from "../server/graphql-proxy";

export const config = {
  runtime: "edge",
};

export default async function handler(request: Request): Promise<Response> {
  return handleGraphqlProxy(request);
}
