using System;
using System.IO;
using Microsoft.Build.Framework;
using Microsoft.Build.Utilities;

namespace Contoso.Build.Tasks
{
    /// <summary>
    /// Copies the license file into the package staging directory.
    /// </summary>
    [MSBuildMultiThreadableTask]
    public class CopyLicense : Task, IMultiThreadableTask
    {
        public TaskEnvironment TaskEnvironment { get; set; } = TaskEnvironment.Fallback;

        [Required]
        public string LicenseFile { get; set; }

        [Required]
        public string StagingDirectory { get; set; }

        [Output]
        public string CopiedLicense { get; set; }

        public override bool Execute()
        {
            AbsolutePath source;
            AbsolutePath stagingDirectory;
            try
            {
                source = TaskEnvironment.GetAbsolutePath(LicenseFile);
                stagingDirectory = TaskEnvironment.GetAbsolutePath(StagingDirectory);
            }
            catch (ArgumentException ex)
            {
                Log.LogError("Invalid path: {0}", ex.Message);
                return false;
            }

            if (!File.Exists(source))
            {
                Log.LogError("License file '{0}' was not found.", source.OriginalValue);
                return false;
            }

            string fileName = Path.GetFileName(LicenseFile);
            Directory.CreateDirectory(stagingDirectory);
            File.Copy(source, Path.Combine(stagingDirectory, fileName), overwrite: true);

            CopiedLicense = Path.Combine(StagingDirectory, fileName);
            return true;
        }
    }
}
