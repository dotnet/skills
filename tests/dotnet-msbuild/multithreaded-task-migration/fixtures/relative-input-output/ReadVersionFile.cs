using System.IO;
using Microsoft.Build.Framework;
using Microsoft.Build.Utilities;

namespace Contoso.Build.Tasks
{
    /// <summary>
    /// Reads the product version from a text file and writes a stamp file next to the build output.
    /// </summary>
    public class ReadVersionFile : Task
    {
        [Required]
        public string VersionFile { get; set; }

        public string OutputDirectory { get; set; }

        [Output]
        public string Version { get; set; }

        [Output]
        public string StampFile { get; set; }

        public override bool Execute()
        {
            if (!File.Exists(VersionFile))
            {
                Log.LogError("Version file '{0}' was not found.", VersionFile);
                return false;
            }

            Version = File.ReadAllText(VersionFile).Trim();

            StampFile = Path.Combine(string.IsNullOrEmpty(OutputDirectory) ? BuildLocations.DefaultOutputDirectory() : OutputDirectory, "version.stamp");
            Directory.CreateDirectory(Path.GetDirectoryName(StampFile));
            File.WriteAllText(StampFile, Version);

            Log.LogMessage(MessageImportance.Low, "Wrote version {0} to '{1}'.", Version, StampFile);
            return true;
        }
    }

}
