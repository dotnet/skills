using Microsoft.Build.Framework;
using Microsoft.Build.Utilities;

namespace Contoso.Build.Tasks
{
    /// <summary>
    /// Reports a missing workload exactly once per build, no matter how many projects call it.
    /// </summary>
    public class ReportMissingWorkloadOnce : Task
    {
        private const string ReportedKey = "Contoso.Build.Tasks.MissingWorkloadReported";

        [Required]
        public string WorkloadName { get; set; }

        public override bool Execute()
        {
            var engine = (IBuildEngine4)BuildEngine;
            if (engine.GetRegisteredTaskObject(ReportedKey, RegisteredTaskObjectLifetime.Build) != null)
            {
                return false;
            }

            engine.RegisterTaskObject(ReportedKey, new object(), RegisteredTaskObjectLifetime.Build, allowEarlyCollection: false);
            Log.LogError("The '{0}' workload is not installed. Run 'dotnet workload install {0}'.", WorkloadName);
            return false;
        }
    }
}
