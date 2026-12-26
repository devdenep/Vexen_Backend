import dotenv from "dotenv";

// Same API env as the launcher. Explicit process variables have precedence.
dotenv.config({path:["apps/api/.env",".env"],quiet:true});
try {
  const { socialConfigurationReport } = await import("../apps/api/src/social/readiness.js");
  const report = socialConfigurationReport();
  console.log(JSON.stringify(report,null,2)); // Names/status/callbacks only, never credentials.
  if (process.argv.includes("--ready")) {
    if (!report.workerEnabled) report.issues.push("SOCIAL_WORKER_ENABLED sigue desactivado.");
    for(const provider of report.providers)if(!provider.configured)report.issues.push(`${provider.provider}: falta configurar la app.`);
    if(report.issues.length){console.error(report.issues.join("\n"));process.exitCode=1;}
  } else if(!report.valid)process.exitCode=1;
} catch(error) {console.error(error instanceof Error?error.message:"Configuración Social inválida.");process.exitCode=1;}
