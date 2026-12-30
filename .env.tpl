# Operator/server/CI secrets manifest: references only, safe to commit.
# Add references only for services owned by the generated project.
# Local operator development may use op run --env-file=.env.tpl -- <command>.
# Installed consumers use native enrollment or their explicit credential seam.

CORTEX_REVIEWER=op://Cortex/Cortex ENV/CORTEX_REVIEWER

CORTEX_PRODUCTION_OPERATOR_CLIENT_ID=op://Cortex/Cortex ENV/CORTEX_PRODUCTION_OPERATOR_CLIENT_ID
CORTEX_PRODUCTION_OPERATOR_CLIENT_SECRET=op://Cortex/Cortex ENV/CORTEX_PRODUCTION_OPERATOR_CLIENT_SECRET

CORTEX_REHEARSAL_OPERATOR_CLIENT_ID=op://Cortex/Cortex ENV/CORTEX_REHEARSAL_OPERATOR_CLIENT_ID
CORTEX_REHEARSAL_OPERATOR_CLIENT_SECRET=op://Cortex/Cortex ENV/CORTEX_REHEARSAL_OPERATOR_CLIENT_SECRET

CORTEX_REHEARSAL_CLI_CLIENT_ID=op://Cortex/Cortex ENV/CORTEX_REHEARSAL_CLI_CLIENT_ID
CORTEX_REHEARSAL_CLI_CLIENT_SECRET=op://Cortex/Cortex ENV/CORTEX_REHEARSAL_CLI_CLIENT_SECRET
