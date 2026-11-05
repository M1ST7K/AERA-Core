# AERA — OpenAI public directory package (pre-submission draft)

The `distribution/chatgpt/` directory is the ZIP root, **not the whole Core repository**. Archive its contents so `plugin.json` and `mcp.json` are at the ZIP top level. No hooks, app references, or credentials belong in the ZIP.

## Status
Code-only review candidate. **Not submitted, approved, deployed, or publicly listed.** The icon is a simple draft mark and needs AERA brand sign-off. The five positive and three negative examples in `plugin.json` are review scenarios, **not executed acceptance evidence**. The OAuth settings require actual production OAuth enablement and end-to-end client tests. If AERA has not completed the OpenAI OIDC/UserInfo and workspace-domain requirements, do not submit.

## Packaging (from an authorized local checkout of this Core branch)
```sh
cd distribution/chatgpt
zip -r aera-analytics-openai-draft.zip plugin.json mcp.json assets skills
```

Upload only after owner authorization, portal domain ownership confirmation, synthetic reviewer workspace/account preparation, authentic 5+3 scenario results, recording of a video walkthrough, security/privacy review, and production deployment via a **separate approved Core release gate**.

References: https://developers.openai.com/plugins/build/plugins and https://developers.openai.com/plugins/deploy/submission .
