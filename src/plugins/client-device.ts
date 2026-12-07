import fp from "fastify-plugin";
import type { FastifyPluginAsync } from "fastify";
import {
  extractClientDevice,
  type ClientDeviceInfo,
} from "../utils/client-device.js";

declare module "fastify" {
  interface FastifyRequest {
    clientDevice: ClientDeviceInfo;
  }
}

const clientDevicePlugin: FastifyPluginAsync = async (fastify) => {
  fastify.decorateRequest("clientDevice", null as unknown as ClientDeviceInfo);

  fastify.addHook("onRequest", async (request) => {
    request.clientDevice = extractClientDevice(request);
  });
};

export default fp(clientDevicePlugin, {
  name: "client-device",
});
