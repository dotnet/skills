namespace Contoso.Build.Tasks
{
    /// <summary>
    /// Shared helpers for locating build folders.
    /// </summary>
    internal static class BuildLocations
    {
        /// <summary>
        /// Returns the folder for intermediate files. CONTOSO_OBJ_DIR overrides the default "obj".
        /// </summary>
        public static string DefaultOutputDirectory()
        {
            string overrideDirectory = System.Environment.GetEnvironmentVariable("CONTOSO_OBJ_DIR");
            return string.IsNullOrEmpty(overrideDirectory) ? "obj" : overrideDirectory;
        }
    }
}
