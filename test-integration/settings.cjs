/* global module, process */
module.exports = {
  flowFile: "flows.json",
  // Keep flows_cred.json readable so integration tests can assert credential survival.
  credentialSecret: false,
  adminAuth: {
    type: "credentials",
    users: [],
    tokens: async (candidate) => {
      const token = process.env.NODE_RED_TOKEN;
      return candidate === token ? { username: "integration", permissions: "*" } : null;
    },
  },
};
