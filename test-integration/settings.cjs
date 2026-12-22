/* global module, process */
module.exports = {
  flowFile: "flows.json",
  adminAuth: {
    type: "credentials",
    users: [],
    tokens: async (candidate) => {
      const token = process.env.NODE_RED_TOKEN;
      return candidate === token ? { username: "integration", permissions: "*" } : null;
    },
  },
};
