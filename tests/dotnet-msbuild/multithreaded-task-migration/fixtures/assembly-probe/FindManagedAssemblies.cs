using System;
using System.Collections.Generic;
using System.IO;
using System.Reflection;
using Microsoft.Build.Framework;
using Microsoft.Build.Utilities;

namespace Contoso.Build.Tasks
{
    /// <summary>
    /// Splits a list of files into managed assemblies and everything else. Native binaries and
    /// data files are expected in the input and are not an error. Missing files are errors.
    /// </summary>
    public class FindManagedAssemblies : Task
    {
        // Reading assembly metadata is slow, so results are reused across task invocations.
        // A null value means the file is not a managed assembly.
        private static readonly Dictionary<string, string> s_assemblyNames = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);

        [Required]
        public ITaskItem[] Files { get; set; }

        [Output]
        public ITaskItem[] ManagedAssemblies { get; set; }

        [Output]
        public ITaskItem[] OtherFiles { get; set; }

        public override bool Execute()
        {
            var managed = new List<ITaskItem>();
            var other = new List<ITaskItem>();

            foreach (ITaskItem file in Files)
            {
                if (!File.Exists(file.ItemSpec))
                {
                    Log.LogError("Input file '{0}' was not found.", file.ItemSpec);
                    return false;
                }

                if (!s_assemblyNames.TryGetValue(file.ItemSpec, out string assemblyName))
                {
                    try
                    {
                        assemblyName = AssemblyName.GetAssemblyName(file.ItemSpec).Name;
                    }
                    catch (BadImageFormatException)
                    {
                        // Not a managed assembly.
                        assemblyName = null;
                    }
                    catch (IOException ex)
                    {
                        Log.LogError("Could not read assembly metadata for '{0}': {1}", file.ItemSpec, ex.Message);
                        return false;
                    }

                    s_assemblyNames[file.ItemSpec] = assemblyName;
                }

                if (assemblyName != null)
                {
                    file.SetMetadata("AssemblyName", assemblyName);
                    managed.Add(file);
                }
                else
                {
                    other.Add(file);
                }
            }

            ManagedAssemblies = managed.ToArray();
            OtherFiles = other.ToArray();
            return true;
        }
    }
}
